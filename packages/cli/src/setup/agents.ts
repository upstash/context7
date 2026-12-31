import { readFile, stat } from "fs/promises";
import { dirname, join } from "path";
import { isDeepStrictEqual } from "util";
import { homedir } from "os";

import { log } from "../utils/logger.js";
import { pathExists } from "../utils/path-exists.js";
import type { CheckedPath } from "../utils/checked-path.js";
import { assertInsideProject, type ProjectPathUse } from "../utils/project-path.js";

export type Transport = "http" | "stdio";

export type AuthOptions =
  { mode: "api-key"; apiKey: string } | { mode: "oauth" | "none"; apiKey?: never };
export type AuthMode = AuthOptions["mode"];

export const AUTH_MODE_LABELS: Record<AuthMode, string> = {
  oauth: "OAuth",
  "api-key": "API Key",
  none: "no authentication",
};

export const STDIO_PACKAGE = "@upstash/context7-mcp";

// Only carry over an exact package spec. In particular, npm aliases, URLs and
// paths can resolve to code outside the Context7 package.
export function stdioPackage(args: unknown): string | undefined {
  if (!Array.isArray(args)) return undefined;
  const prefix = `${STDIO_PACKAGE}@`;
  const version =
    /^(?:[a-zA-Z][a-zA-Z0-9._-]*|[~^]?\d+(?:\.\d+){0,2}(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?)$/;
  return args.find((arg): arg is string => {
    // The wildcard in tar.gz is deliberate. Some npm versions also treat
    // suffixes like .tar-gz as local archives, even after a package name.
    if (typeof arg !== "string" || /\.(?:tar|tar.gz|tgz)$/i.test(arg)) return false;
    return (
      arg === STDIO_PACKAGE || (arg.startsWith(prefix) && version.test(arg.slice(prefix.length)))
    );
  });
}

function withoutTrailingKey(value: unknown): unknown {
  return Array.isArray(value) && value.at(-2) === "--api-key" && typeof value.at(-1) === "string"
    ? value.slice(0, -2)
    : value;
}

export function warnOnStdioReset(
  existing: Record<string, unknown>,
  replacement: Record<string, unknown>
): void {
  // An HTTP entry has no stdio invocation to reset.
  if (!("command" in existing) && !("args" in existing)) return;

  // Ignore key rotation and fields added by setup. Warn about any setting lost or changed.
  const resetsSetting = Object.entries(existing).some(([key, value]) => {
    if (key === "command" || key === "args") {
      return !isDeepStrictEqual(withoutTrailingKey(value), withoutTrailingKey(replacement[key]));
    }
    return !isDeepStrictEqual(value, replacement[key]);
  });
  if (resetsSetting) {
    log.warn(
      "Setup will reset the Context7 command to npx and remove custom startup settings. Reapply only trusted settings if your system needs them."
    );
  }
}

export function stdioArgs(auth: AuthOptions, spec = STDIO_PACKAGE): string[] {
  const args = ["-y", spec];
  if (auth.mode === "api-key") {
    args.push("--api-key", auth.apiKey);
  }
  return args;
}

function stdioEntry(auth: AuthOptions): Record<string, unknown> {
  return { command: "npx", args: stdioArgs(auth) };
}

function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

function claudeGlobalMcpPath(): string {
  if (process.env.CLAUDE_CONFIG_DIR) {
    return join(claudeConfigDir(), ".claude.json");
  }
  return join(homedir(), ".claude.json");
}

/** The user data folder name of each VS Code build. */
export type VscodeAppFolder = "Code" | "Code - Insiders";

export function resolveVscodeUserDir(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  env: { APPDATA?: string; XDG_CONFIG_HOME?: string } = {
    APPDATA: process.env.APPDATA,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  },
  appFolder: VscodeAppFolder = "Code"
): string {
  if (platform === "win32") {
    return join(env.APPDATA || join(home, "AppData", "Roaming"), appFolder, "User");
  }
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", appFolder, "User");
  }
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), appFolder, "User");
}

export function resolveDevinConfigDir(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  env: { APPDATA?: string } = { APPDATA: process.env.APPDATA }
): string {
  if (platform === "win32") {
    return join(env.APPDATA || join(home, "AppData", "Roaming"), "devin");
  }
  return join(home, ".config", "devin");
}

/**
 * Mirrors pi's own config directory lookup: `PI_CODING_AGENT_DIR` overrides
 * `~/.pi/agent`, with a leading `~` expanded to the home directory.
 */
export function resolvePiAgentDir(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  env: { PI_CODING_AGENT_DIR?: string } = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR }
): string {
  const override = env.PI_CODING_AGENT_DIR;
  if (!override) return join(home, ".pi", "agent");
  if (override === "~") return home;
  if (override.startsWith("~/") || (platform === "win32" && override.startsWith("~\\"))) {
    return join(home, override.slice(2));
  }
  return override;
}

/** Where setup and remove act: the current project, or the user's own config. */
export type Scope = "project" | "global";

export type RuleType =
  | {
      kind: "file";
      dir: (scope: Scope) => string;
      filename: string;
      contentPrefix?: string;
    }
  | AppendRule;

export interface AppendRule {
  kind: "append";
  file: (scope: Scope) => string;
  sectionMarker: string;
  /**
   * For agents that load only the first context file they find in a folder: the file names they
   * try, in order. Setup writes the rule into the first one that exists, so a new file never
   * hides the user's own instructions.
   */
  contextFileOrder?: string[];
}

/** A file or folder that setup or remove reads or changes for an agent. */
export interface AgentTarget {
  /** Where it is, for reading and for reporting. */
  readonly path: string;
  /**
   * The path, once it may be changed in the given way: the only source of a
   * `CheckedPath`, which every write and delete needs. A project path that
   * leads outside the project is refused (`assertInsideProject`); the user's
   * own global paths are not checked.
   */
  checked<Use extends ProjectPathUse>(use: Use): Promise<CheckedPath<Use>>;
  /** A path below this one, with the same check. */
  child(...segments: string[]): AgentTarget;
}

function globalTarget(path: string): AgentTarget {
  return {
    path,
    checked: async <Use extends ProjectPathUse>(_use: Use) => path as CheckedPath<Use>,
    child: (...segments) => globalTarget(join(path, ...segments)),
  };
}

function projectPathTarget(path: string): AgentTarget {
  return {
    path,
    checked: async <Use extends ProjectPathUse>(use: Use) => {
      await assertInsideProject(path, use);
      return path as CheckedPath<Use>;
    },
    child: (...segments) => projectPathTarget(join(path, ...segments)),
  };
}

/**
 * A path of the current project, given from its root. Project paths are joined
 * to the current folder here and nowhere else, so each one carries the check.
 * Commands ask for the target they need (`mcpTarget`, `ruleTarget`,
 * `skillsTarget`) and never join the current folder or branch on the scope.
 */
export function projectTarget(...segments: string[]): AgentTarget {
  return projectPathTarget(join(process.cwd(), ...segments));
}

function scopedTarget(scope: Scope, path: (scope: Scope) => string): AgentTarget {
  return scope === "global" ? globalTarget(path("global")) : projectTarget(path("project"));
}

function scopedTargets(
  scope: Scope,
  paths: { globalPaths: string[]; projectPaths: string[] }
): AgentTarget[] {
  return scope === "global"
    ? paths.globalPaths.map(globalTarget)
    : paths.projectPaths.map((path) => projectTarget(path));
}

/** Every file that may hold an append rule, in the agent's lookup order. */
function appendRuleCandidates(rule: AppendRule, scope: Scope): AgentTarget[] {
  if (!rule.contextFileOrder) return [scopedTarget(scope, rule.file)];
  return rule.contextFileOrder.map((name) =>
    scopedTarget(scope, (s) => join(dirname(rule.file(s)), name))
  );
}

/** The file setup writes an append rule into: the first context file the agent loads. */
async function resolveAppendRuleFile(rule: AppendRule, scope: Scope): Promise<AgentTarget> {
  for (const candidate of appendRuleCandidates(rule, scope)) {
    try {
      if ((await stat(candidate.path)).isFile()) return candidate;
    } catch {
      // Not present; try the next name.
    }
  }
  return scopedTarget(scope, rule.file);
}

/** The first file, in the agent's lookup order, that holds the rule's section. */
async function findAppendRuleFile(
  rule: AppendRule,
  scope: Scope
): Promise<AgentTarget | undefined> {
  for (const candidate of appendRuleCandidates(rule, scope)) {
    try {
      if ((await readFile(candidate.path, "utf-8")).includes(rule.sectionMarker)) return candidate;
    } catch {
      // Missing or unreadable; try the next file.
    }
  }
  return undefined;
}

export interface AgentConfig {
  displayName: string;
  /**
   * Hidden agents work only through their flag (for example `--vscode-insiders`).
   * They are left out of the setup picker and setup auto-detection.
   */
  hidden?: boolean;
  setupDescription?: string;
  mcp: {
    projectPaths: string[];
    globalPaths: string[];
    configKey: string;
    buildEntry: (
      auth: AuthOptions,
      transport: Transport,
      mcpUrl: string
    ) => Record<string, unknown>;
    /** Command to finish OAuth sign-in, for agents that do not start it on their own. */
    oauthSignInCommand?: string;
  };
  rule: RuleType;
  skill: {
    name: string;
    dir: (scope: Scope) => string;
  };
  detect: {
    projectPaths: string[];
    globalPaths: string[];
  };
}

/**
 * Attaches the API key as a standard `Authorization: Bearer` header.
 *
 * The name must stay `Authorization`. Codex resolves a server's auth mode from
 * `bearer_token_env_var` or a header literally named `Authorization`
 * (`auth_status_before_discovery` in codex-rs/rmcp-client/src/auth_status.rs);
 * any other name reads as "no credential configured", so it falls through to an
 * OAuth credential stored against the same server name and URL and refreshes it
 * at startup. A dead refresh token then fails the server before the key is ever
 * sent. The server accepts the legacy `CONTEXT7_API_KEY` header too, so existing
 * configs keep working.
 *
 */
function withHeaders(base: Record<string, unknown>, auth: AuthOptions): Record<string, unknown> {
  if (auth.mode === "api-key") {
    return { ...base, headers: { Authorization: `Bearer ${auth.apiKey}` } };
  }
  return base;
}

/** Codex reads HTTP headers from an `http_headers` table. */
function codexHttpEntry(mcpUrl: string, auth: AuthOptions): Record<string, unknown> {
  const { headers, ...entry } = withHeaders({ type: "http", url: mcpUrl }, auth);
  return headers ? { ...entry, http_headers: headers } : entry;
}

/** Grok Build's config folder: `GROK_HOME`, or `~/.grok`. */
export function resolveGrokHome(env: { GROK_HOME?: string } = process.env): string {
  return env.GROK_HOME || join(homedir(), ".grok");
}

function vscodeAgent(
  displayName: string,
  appFolder: VscodeAppFolder,
  extra: Partial<Pick<AgentConfig, "hidden">> = {}
): AgentConfig {
  const userDir = () => resolveVscodeUserDir(undefined, undefined, undefined, appFolder);
  return {
    ...extra,
    displayName,
    mcp: {
      projectPaths: [join(".vscode", "mcp.json")],
      get globalPaths() {
        return [join(userDir(), "mcp.json")];
      },
      configKey: "servers",
      buildEntry: (auth, transport, mcpUrl) =>
        transport === "stdio"
          ? { type: "stdio", ...stdioEntry(auth) }
          : withHeaders({ type: "http", url: mcpUrl }, auth),
    },
    rule: {
      kind: "file",
      dir: (scope) =>
        scope === "global" ? join(userDir(), "prompts") : join(".github", "instructions"),
      filename: "context7.instructions.md",
      contentPrefix: `---\napplyTo: "**"\n---\n\n`,
    },
    skill: {
      name: "context7-mcp",
      dir: (scope) =>
        scope === "global" ? join(homedir(), ".agents", "skills") : join(".agents", "skills"),
    },
    detect: {
      projectPaths: [".vscode"],
      get globalPaths() {
        return [userDir()];
      },
    },
  };
}

const agents = {
  claude: {
    displayName: "Claude Code",
    mcp: {
      projectPaths: [".mcp.json"],
      get globalPaths() {
        return [claudeGlobalMcpPath()];
      },
      configKey: "mcpServers",
      buildEntry: (auth, transport, mcpUrl) =>
        transport === "stdio" ? stdioEntry(auth) : withHeaders({ type: "http", url: mcpUrl }, auth),
    },
    rule: {
      kind: "file",
      dir: (scope) =>
        scope === "global" ? join(claudeConfigDir(), "rules") : join(".claude", "rules"),
      filename: "context7.md",
    },
    skill: {
      name: "context7-mcp",
      dir: (scope) =>
        scope === "global" ? join(claudeConfigDir(), "skills") : join(".claude", "skills"),
    },
    detect: {
      projectPaths: [".mcp.json", ".claude"],
      get globalPaths() {
        return [claudeConfigDir()];
      },
    },
  },

  cursor: {
    displayName: "Grok Build (formerly Cursor)",
    mcp: {
      projectPaths: [join(".cursor", "mcp.json")],
      globalPaths: [join(homedir(), ".cursor", "mcp.json")],
      configKey: "mcpServers",
      buildEntry: (auth, transport, mcpUrl) =>
        transport === "stdio" ? stdioEntry(auth) : withHeaders({ url: mcpUrl }, auth),
    },
    rule: {
      kind: "file",
      dir: (scope) =>
        scope === "global" ? join(homedir(), ".cursor", "rules") : join(".cursor", "rules"),
      filename: "context7.mdc",
      contentPrefix: `---\nalwaysApply: true\n---\n\n`,
    },
    skill: {
      name: "context7-mcp",
      dir: (scope) =>
        scope === "global" ? join(homedir(), ".cursor", "skills") : join(".cursor", "skills"),
    },
    detect: {
      projectPaths: [".cursor"],
      globalPaths: [join(homedir(), ".cursor")],
    },
  },

  vscode: vscodeAgent("VS Code", "Code"),

  // VS Code Insiders keeps its own user folder, but shares the workspace
  // `.vscode/mcp.json` with stable VS Code. Few users run it, so it is
  // available only through `--vscode-insiders`.
  "vscode-insiders": vscodeAgent("VS Code Insiders", "Code - Insiders", { hidden: true }),

  devin: {
    displayName: "Devin",
    mcp: {
      projectPaths: [join(".devin", "mcp_config.json")],
      get globalPaths() {
        return [join(resolveDevinConfigDir(), "mcp_config.json")];
      },
      configKey: "mcpServers",
      buildEntry: (auth, transport, mcpUrl) =>
        transport === "stdio"
          ? stdioEntry(auth)
          : withHeaders({ transport: "http", url: mcpUrl }, auth),
    },
    rule: {
      kind: "append",
      file: (scope) =>
        scope === "global" ? join(resolveDevinConfigDir(), "AGENTS.md") : "AGENTS.md",
      sectionMarker: "<!-- context7 -->",
    },
    skill: {
      name: "context7-mcp",
      dir: (scope) =>
        scope === "global" ? join(resolveDevinConfigDir(), "skills") : join(".devin", "skills"),
    },
    detect: {
      projectPaths: [".devin"],
      get globalPaths() {
        return [resolveDevinConfigDir()];
      },
    },
  },

  copilot: {
    displayName: "GitHub Copilot CLI",
    mcp: {
      projectPaths: [".mcp.json"],
      globalPaths: [join(homedir(), ".copilot", "mcp-config.json")],
      configKey: "mcpServers",
      buildEntry: (auth, transport, mcpUrl) =>
        transport === "stdio"
          ? { type: "stdio", ...stdioEntry(auth), tools: ["*"] }
          : withHeaders({ type: "http", url: mcpUrl, tools: ["*"] }, auth),
    },
    rule: {
      kind: "append",
      file: (scope) =>
        scope === "global" ? join(homedir(), ".copilot", "AGENTS.md") : "AGENTS.md",
      sectionMarker: "<!-- context7 -->",
    },
    skill: {
      name: "context7-mcp",
      dir: (scope) =>
        scope === "global" ? join(homedir(), ".agents", "skills") : join(".agents", "skills"),
    },
    detect: {
      // Copilot shares .mcp.json with Claude Code, so project ownership cannot
      // be inferred safely. Project setup remains available via --copilot.
      projectPaths: [],
      globalPaths: [join(homedir(), ".copilot")],
    },
  },

  opencode: {
    displayName: "OpenCode",
    mcp: {
      projectPaths: ["opencode.json", "opencode.jsonc", ".opencode.json", ".opencode.jsonc"],
      globalPaths: [
        join(homedir(), ".config", "opencode", "opencode.json"),
        join(homedir(), ".config", "opencode", "opencode.jsonc"),
        join(homedir(), ".config", "opencode", ".opencode.json"),
        join(homedir(), ".config", "opencode", ".opencode.jsonc"),
      ],
      configKey: "mcp",
      buildEntry: (auth, transport, mcpUrl) =>
        transport === "stdio"
          ? { type: "local", command: ["npx", ...stdioArgs(auth)], enabled: true }
          : withHeaders({ type: "remote", url: mcpUrl, enabled: true }, auth),
    },
    rule: {
      kind: "append",
      file: (scope) =>
        scope === "global" ? join(homedir(), ".config", "opencode", "AGENTS.md") : "AGENTS.md",
      sectionMarker: "<!-- context7 -->",
    },
    skill: {
      name: "context7-mcp",
      dir: (scope) =>
        scope === "global" ? join(homedir(), ".agents", "skills") : join(".agents", "skills"),
    },
    detect: {
      projectPaths: ["opencode.json", "opencode.jsonc", ".opencode.json", ".opencode.jsonc"],
      globalPaths: [join(homedir(), ".config", "opencode")],
    },
  },

  codex: {
    displayName: "Codex",
    mcp: {
      projectPaths: [join(".codex", "config.toml")],
      globalPaths: [join(homedir(), ".codex", "config.toml")],
      configKey: "mcp_servers",
      buildEntry: (auth, transport, mcpUrl) =>
        transport === "stdio" ? stdioEntry(auth) : codexHttpEntry(mcpUrl, auth),
    },
    rule: {
      kind: "append",
      file: (scope) => (scope === "global" ? join(homedir(), ".codex", "AGENTS.md") : "AGENTS.md"),
      sectionMarker: "<!-- context7 -->",
    },
    skill: {
      name: "context7-mcp",
      dir: (scope) =>
        scope === "global" ? join(homedir(), ".agents", "skills") : join(".agents", "skills"),
    },
    detect: {
      projectPaths: [".codex"],
      globalPaths: [join(homedir(), ".codex")],
    },
  },

  // Grok Build lists MCP tools only through its search_tool, so the rule and skill are what
  // tell its model to look Context7 up. By default it also reads ~/.cursor and ~/.claude rules
  // and AGENTS.md / CLAUDE.md, so a user who also set up Cursor or Claude Code sees the rule
  // twice. We accept that: those files belong to the other agents.
  grok: {
    displayName: "Grok Build",
    mcp: {
      projectPaths: [join(".grok", "config.toml")],
      get globalPaths() {
        return [join(resolveGrokHome(), "config.toml")];
      },
      configKey: "mcp_servers",
      buildEntry: (auth, transport, mcpUrl) =>
        transport === "stdio" ? stdioEntry(auth) : withHeaders({ url: mcpUrl }, auth),
      oauthSignInCommand: "grok mcp login context7",
    },
    rule: {
      kind: "file",
      dir: (scope) =>
        scope === "global" ? join(resolveGrokHome(), "rules") : join(".grok", "rules"),
      filename: "context7.md",
    },
    skill: {
      name: "context7-mcp",
      dir: (scope) =>
        scope === "global" ? join(resolveGrokHome(), "skills") : join(".grok", "skills"),
    },
    detect: {
      projectPaths: [".grok"],
      get globalPaths() {
        return [resolveGrokHome()];
      },
    },
  },

  // Antigravity is built on Gemini infrastructure and shares ~/.gemini/. Per
  // the official Codelabs guide, Antigravity 2.0/IDE/CLI read MCP servers from
  // ~/.gemini/config/mcp_config.json globally; there is no project-level MCP
  // config, so projectPaths is empty and setupAgent falls back to global.
  antigravity: {
    displayName: "Antigravity",
    setupDescription: "Set up for Antigravity (.agent/skills)",
    mcp: {
      projectPaths: [],
      globalPaths: [join(homedir(), ".gemini", "config", "mcp_config.json")],
      configKey: "mcpServers",
      buildEntry: (auth, transport, mcpUrl) =>
        transport === "stdio" ? stdioEntry(auth) : withHeaders({ serverUrl: mcpUrl }, auth),
    },
    rule: {
      kind: "append",
      file: (scope) => (scope === "global" ? join(homedir(), ".gemini", "GEMINI.md") : "GEMINI.md"),
      sectionMarker: "<!-- context7 -->",
    },
    skill: {
      name: "context7-mcp",
      dir: (scope) =>
        scope === "global" ? join(homedir(), ".agent", "skills") : join(".agent", "skills"),
    },
    detect: {
      projectPaths: [".agent"],
      globalPaths: [join(homedir(), ".gemini", "antigravity"), join(homedir(), ".agent")],
    },
  },

  gemini: {
    displayName: "Gemini CLI",
    mcp: {
      projectPaths: [join(".gemini", "settings.json")],
      globalPaths: [join(homedir(), ".gemini", "settings.json")],
      configKey: "mcpServers",
      buildEntry: (auth, transport, mcpUrl) =>
        transport === "stdio" ? stdioEntry(auth) : withHeaders({ httpUrl: mcpUrl }, auth),
    },
    rule: {
      kind: "append",
      file: (scope) => (scope === "global" ? join(homedir(), ".gemini", "GEMINI.md") : "GEMINI.md"),
      sectionMarker: "<!-- context7 -->",
    },
    skill: {
      name: "context7-mcp",
      dir: (scope) =>
        scope === "global" ? join(homedir(), ".gemini", "skills") : join(".gemini", "skills"),
    },
    detect: {
      projectPaths: [".gemini"],
      globalPaths: [join(homedir(), ".gemini")],
    },
  },

  // Pi has built-in MCP support from v0.99.0. Without an explicit exposure it
  // hides MCP tools behind codemode scripts, so the rule's direct calls to
  // resolve-library-id and query-docs would not find them. Pi's docs recommend
  // `direct` for small, frequently used servers like Context7.
  pi: {
    displayName: "Pi",
    mcp: {
      projectPaths: [join(".pi", "mcp.json")],
      get globalPaths() {
        return [join(resolvePiAgentDir(), "mcp.json")];
      },
      configKey: "mcpServers",
      buildEntry: (auth, transport, mcpUrl) => ({
        ...(transport === "stdio" ? stdioEntry(auth) : withHeaders({ url: mcpUrl }, auth)),
        exposure: "direct",
      }),
      oauthSignInCommand: "pi mcp login context7",
    },
    rule: {
      kind: "append",
      file: (scope) => (scope === "global" ? join(resolvePiAgentDir(), "AGENTS.md") : "AGENTS.md"),
      sectionMarker: "<!-- context7 -->",
      // Pi reads one context file per folder, so a new AGENTS.md would hide an existing CLAUDE.md.
      contextFileOrder: ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"],
    },
    skill: {
      name: "context7-mcp",
      dir: (scope) =>
        scope === "global" ? join(homedir(), ".agents", "skills") : join(".agents", "skills"),
    },
    detect: {
      projectPaths: [".pi"],
      get globalPaths() {
        return [resolvePiAgentDir()];
      },
    },
  },
} satisfies Record<string, AgentConfig>;

export type SetupAgent = keyof typeof agents;

/** Commander stores `--vscode-insiders` as `vscodeInsiders`. */
type CamelCase<S extends string> = S extends `${infer Head}-${infer Tail}`
  ? `${Head}${Capitalize<CamelCase<Tail>>}`
  : S;
export type AgentOptionKey = CamelCase<SetupAgent>;

export function agentOptionKey(name: SetupAgent): AgentOptionKey {
  return name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()) as AgentOptionKey;
}

export function getAgent(name: SetupAgent): AgentConfig {
  return agents[name];
}

export const ALL_AGENT_NAMES: SetupAgent[] = Object.keys(agents) as SetupAgent[];

/** Agents shown in the setup picker and found by setup auto-detection. */
export const LISTED_AGENT_NAMES: SetupAgent[] = ALL_AGENT_NAMES.filter(
  (name) => !getAgent(name).hidden
);

/**
 * The agent's MCP config in a scope: the first candidate that exists, else the
 * first one. Undefined when the agent has none there (Antigravity has no
 * project config).
 */
export async function mcpTarget(
  agentName: SetupAgent,
  scope: Scope
): Promise<AgentTarget | undefined> {
  const candidates = scopedTargets(scope, getAgent(agentName).mcp);
  for (const candidate of candidates) {
    if (await pathExists(candidate.path)) return candidate;
  }
  return candidates[0];
}

/** The MCP config setup writes: the scope's own, or the global config when the scope has none. */
export async function setupMcpTarget(agentName: SetupAgent, scope: Scope): Promise<AgentTarget> {
  const target = (await mcpTarget(agentName, scope)) ?? (await mcpTarget(agentName, "global"));
  if (!target) throw new Error(`${getAgent(agentName).displayName} has no MCP config path`);
  return target;
}

function ruleFileTarget(rule: Extract<RuleType, { kind: "file" }>, scope: Scope): AgentTarget {
  return scopedTarget(scope, rule.dir).child(rule.filename);
}

/** The file setup writes the rule into: the rule file, or the context file that takes its section. */
export async function ruleTarget(agentName: SetupAgent, scope: Scope): Promise<AgentTarget> {
  const rule = getAgent(agentName).rule;
  return rule.kind === "file" ? ruleFileTarget(rule, scope) : resolveAppendRuleFile(rule, scope);
}

/** The folder the agent's skills are installed in. */
export function skillsTarget(agentName: SetupAgent, scope: Scope): AgentTarget {
  return scopedTarget(scope, getAgent(agentName).skill.dir);
}

/** The file that holds the agent's rule now: its rule file, or the context file with its section. */
export async function findInstalledRule(
  agentName: SetupAgent,
  scope: Scope
): Promise<AgentTarget | undefined> {
  const rule = getAgent(agentName).rule;
  if (rule.kind === "append") return findAppendRuleFile(rule, scope);
  const file = ruleFileTarget(rule, scope);
  return (await pathExists(file.path)) ? file : undefined;
}

export async function detectAgents(scope: Scope): Promise<SetupAgent[]> {
  const detected: SetupAgent[] = [];

  for (const name of LISTED_AGENT_NAMES) {
    const agent: AgentConfig = agents[name];
    for (const target of scopedTargets(scope, agent.detect)) {
      if (await pathExists(target.path)) {
        detected.push(name);
        break;
      }
    }
  }

  return detected;
}
