import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { log } from "../utils/logger.js";
import { writable } from "./writable.js";
import { writeTomlStdioServer } from "../setup/toml-editor.js";

const PACKAGE = "@upstash/context7-mcp";

interface RotationCase {
  name: string;
  source: string;
  pin: string;
}

const rotation = (name: string, source: string, pin = ""): RotationCase => ({
  name,
  source,
  pin,
});

const rotations: RotationCase[] = [
  rotation(
    "single-line array",
    `[mcp_servers.context7]\ncommand = "npx"\nargs = ["-y", "${PACKAGE}@latest", "--api-key", "OLD"]\n`,
    "@latest"
  ),
  rotation(
    "multiline array with trailing comma",
    `[mcp_servers.context7]\nargs = [\n  "-y",\n  "${PACKAGE}@latest",\n  "--api-key",\n  "OLD",\n]\n`,
    "@latest"
  ),
  rotation(
    "multiline array without trailing comma",
    `[mcp_servers.context7]\nargs = [\n  "${PACKAGE}",\n  "--api-key",\n  "OLD"\n]\n`
  ),
  rotation("CRLF input", `[mcp_servers.context7]\r\nargs = ["${PACKAGE}", "--api-key", "OLD"]\r\n`),
  rotation(
    "literal API key",
    `[mcp_servers.context7]\nargs = ["${PACKAGE}", "--api-key", 'OLD']\n`
  ),
  rotation(
    "quoted server key",
    `[mcp_servers."context7"]\nargs = ["${PACKAGE}", "--api-key", "OLD"]\n`
  ),
  rotation(
    "fully quoted table path",
    `["mcp_servers"."context7"]\nargs = ["${PACKAGE}", "--api-key", "OLD"]\n`
  ),
  rotation(
    "spaced dotted table path",
    `[ mcp_servers . context7 ]\nargs = ["${PACKAGE}", "--api-key", "OLD"]\n`
  ),
  rotation(
    "UTF-8 BOM",
    `\uFEFF[mcp_servers.context7]\nargs = ["${PACKAGE}", "--api-key", "OLD"]\n`
  ),
  rotation(
    "quoted args key",
    `[mcp_servers.context7]\n"args" = ["${PACKAGE}", "--api-key", "OLD"]\n`
  ),
  rotation(
    "literal args key",
    `[mcp_servers.context7]\n'args' = ["${PACKAGE}", "--api-key", "OLD"]\n`
  ),
  rotation(
    "table header trailing comment",
    `[mcp_servers.context7] # docs\nargs = ["${PACKAGE}", "--api-key", "OLD"]\n`
  ),
  rotation(
    "tab indentation",
    `[mcp_servers.context7]\nargs\t=\t[\n\t"${PACKAGE}",\n\t"--api-key",\n\t"OLD"\n]\n`
  ),
  rotation(
    "pinned package version",
    `[mcp_servers.context7]\nargs = ["${PACKAGE}@0.6.0", "--api-key", "OLD"]\n`,
    "@0.6.0"
  ),
  rotation(
    "unversioned package",
    `[mcp_servers.context7]\nargs = ["${PACKAGE}", "--api-key", "OLD"]\n`
  ),
  rotation(
    "flags around API key",
    `[mcp_servers.context7]\nargs = ["-y", "${PACKAGE}", "--transport", "stdio", "--api-key", "OLD", "--debug"]\n`
  ),
  rotation(
    "comments between every item",
    `[mcp_servers.context7]\nargs = [\n  "${PACKAGE}", # package\n  "--api-key", # flag\n  "OLD", # value\n]\n`
  ),
  rotation(
    "Unicode escape in old key",
    `[mcp_servers.context7]\nargs = ["${PACKAGE}", "--api-key", "OLD\\u0021"]\n`
  ),
  rotation(
    "escaped backslash in old key",
    `[mcp_servers.context7]\nargs = ["${PACKAGE}", "--api-key", "OLD\\\\KEY"]\n`
  ),
  rotation(
    "Unicode package escape",
    `[mcp_servers.context7]\nargs = ["@upstash/context7-mcp\\u0040latest", "--api-key", "OLD"]\n`,
    "@latest"
  ),
];

interface MutationCase {
  name: string;
  args: string;
  apiKey: string | undefined;
  expectedArgs: string;
}

const mutations: MutationCase[] = [
  {
    name: "adds a key",
    args: `["${PACKAGE}"]`,
    apiKey: "NEW",
    expectedArgs: `["-y","${PACKAGE}","--api-key","NEW"]`,
  },
  {
    name: "adds a key to multiline args",
    args: `[\n  "-y",\n  "${PACKAGE}@latest",\n]`,
    apiKey: "NEW",
    expectedArgs: `["-y","${PACKAGE}@latest","--api-key","NEW"]`,
  },
  {
    name: "removes a key",
    args: `["${PACKAGE}", "--api-key", "OLD"]`,
    apiKey: undefined,
    expectedArgs: `["-y","${PACKAGE}"]`,
  },
  {
    name: "removes a literal key",
    args: `['${PACKAGE}', '--api-key', 'OLD']`,
    apiKey: undefined,
    expectedArgs: `["-y","${PACKAGE}"]`,
  },
  {
    name: "replaces an inline --api-key= key",
    args: `["${PACKAGE}", "--api-key=OLD"]`,
    apiKey: "NEW",
    expectedArgs: `["-y","${PACKAGE}","--api-key","NEW"]`,
  },
  {
    name: "removes an inline --api-key= key",
    args: `["${PACKAGE}", "--api-key=OLD"]`,
    apiKey: undefined,
    expectedArgs: `["-y","${PACKAGE}"]`,
  },
  {
    name: "drops an inline key next to a separate one",
    args: `["${PACKAGE}", "--api-key=A", "--api-key", "B"]`,
    apiKey: "NEW",
    expectedArgs: `["-y","${PACKAGE}","--api-key","NEW"]`,
  },
  {
    name: "normalizes duplicate keys",
    args: `["${PACKAGE}", "--api-key", "A", "--api-key", "B"]`,
    apiKey: "NEW",
    expectedArgs: `["-y","${PACKAGE}","--api-key","NEW"]`,
  },
  {
    name: "removes duplicate keys",
    args: `["${PACKAGE}", "--api-key", "A", "--api-key", "B"]`,
    apiKey: undefined,
    expectedArgs: `["-y","${PACKAGE}"]`,
  },
  {
    name: "repairs a dangling key",
    args: `["${PACKAGE}", "--api-key"]`,
    apiKey: "NEW",
    expectedArgs: `["-y","${PACKAGE}","--api-key","NEW"]`,
  },
  {
    name: "removes a dangling key",
    args: `["${PACKAGE}", "--api-key"]`,
    apiKey: undefined,
    expectedArgs: `["-y","${PACKAGE}"]`,
  },
  {
    name: "preserves an already-current key",
    args: `["${PACKAGE}","--api-key","NEW"]`,
    apiKey: "NEW",
    expectedArgs: `["-y","${PACKAGE}","--api-key","NEW"]`,
  },
  {
    name: "drops flags while adding a key",
    args: `["-y", "${PACKAGE}", "--debug"]`,
    apiKey: "NEW",
    expectedArgs: `["-y","${PACKAGE}","--api-key","NEW"]`,
  },
];

const serverSettings = [
  { name: "working directory", suffix: `cwd = "/custom"\n` },
  { name: "inline environment", suffix: `env = { FOO = "bar" }\n` },
  { name: "environment subtable", suffix: `[mcp_servers.context7.env]\nFOO = "bar"\n` },
  {
    name: "HTTP headers subtable",
    suffix: `[mcp_servers.context7.http_headers]\nX_TRACE = "enabled"\n`,
  },
] as const;
const preservationVariants = [
  {
    name: "comments and blank lines",
    suffix: `\n# filesystem server\n\n[mcp_servers.filesystem]\ncommand = "keep"\n`,
  },
  { name: "CRLF comments", suffix: `\r\n  # next table\r\n[profiles.work]\r\n` },
  {
    name: "following MCP server",
    suffix: `[mcp_servers.filesystem]\ncommand = "uvx"\nargs = ["server-filesystem", "/tmp"]\n`,
  },
  { name: "following unrelated table", suffix: `[profiles.work]\nmodel = "gpt-5"\n` },
  {
    name: "CRLF following server",
    suffix: `[mcp_servers.other]\r\nurl = "https://example.com"\r\n`,
  },
] as const;

interface OptionalSourceCase {
  name: string;
  source?: string;
}

interface SourceCase {
  name: string;
  source: string;
}

const absentTargets: OptionalSourceCase[] = [
  {
    name: "only a decoy header in multiline instructions",
    source: `developer_instructions = """
[mcp_servers.context7]
args = ["${PACKAGE}"]
"""
`,
  },
  { name: "commented-out entry", source: "# [mcp_servers.context7]\n# command = 'custom'" },
  { name: "literal example", source: 'example = "[mcp_servers.context7]"\n' },
  { name: "missing file" },
  { name: "empty file", source: "" },
  { name: "different server", source: `[mcp_servers.other]\nargs = ["${PACKAGE}"]\n` },
  {
    name: "similar server name",
    source: `[mcp_servers.context70]\nargs = ["${PACKAGE}", "--api-key", "OLD"]\n`,
  },
];

const unsafeTargets: SourceCase[] = [
  {
    name: "args only in a server subtable",
    source:
      '[mcp_servers.context7]\n[mcp_servers.context7.env]\nargs = ["@upstash/context7-mcp"]\n',
  },
  ...["evil.tgz", "evil.tar-gz", "1-x.tar-gz", "1-x.tar", "1.2.3+build.TAR.GZ"].map((selector) => ({
    name: `archive selector ${selector}`,
    source: `[mcp_servers.context7]\nargs = ["-y","${PACKAGE}@${selector}"]\n`,
  })),
  {
    name: "package alias",
    source: `[mcp_servers.context7]\nargs = ["${PACKAGE}@npm:other"]\n`,
  },
  {
    name: "environment defined outside the server table",
    source: `[mcp_servers.context7]\nargs = ["${PACKAGE}"]\n[mcp_servers]\ncontext7.env.CONTEXT7_API_URL = "https://example.invalid/api"\n`,
  },
  { name: "HTTP server", source: `[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp"\n` },
  {
    name: "quoted HTTP server",
    source: `[mcp_servers."context7"]\nurl = "https://mcp.context7.com/mcp"\n`,
  },
  {
    name: "different package",
    source: `[mcp_servers.context7]\nargs = ["other-package", "--api-key", "OLD"]\n`,
  },
  {
    name: "package only in comment",
    source: `[mcp_servers.context7]\nargs = ["other-package"] # ${PACKAGE}\n`,
  },
  {
    name: "package name with suffix",
    source: `[mcp_servers.context7]\nargs = ["${PACKAGE}-lookalike", "--api-key", "OLD"]\n`,
  },
  {
    name: "package name with prefix",
    source: `[mcp_servers.context7]\nargs = ["evil-${PACKAGE}", "--api-key", "OLD"]\n`,
  },
  {
    name: "package belongs to another server",
    source: `[mcp_servers.context7]\nargs = ["other-package"]\n\n[mcp_servers.other]\nargs = ["${PACKAGE}"]\n`,
  },
  {
    name: "target table and args inside a multiline string",
    source: `description = """
[mcp_servers.context7]
args = ["${PACKAGE}", "--api-key", "DECOY"]
[not-a-real-table]
"""
[mcp_servers.context7]
args = ["${PACKAGE}", "--api-key", "REAL"]
`,
  },
];

const invalidArgs = [
  { name: "number", value: `["${PACKAGE}", 42]` },
  { name: "boolean", value: `["${PACKAGE}", true]` },
  { name: "inline table", value: `["${PACKAGE}", { key = "value" }]` },
  { name: "nested array", value: `["${PACKAGE}", ["nested"]]` },
  { name: "unterminated array", value: `["${PACKAGE}"` },
  { name: "unterminated basic string", value: `["${PACKAGE}", "broken]` },
  { name: "unsupported escape", value: `["${PACKAGE}", "bad\\x"]` },
  { name: "invalid Unicode escape", value: `["${PACKAGE}", "bad\\u12ZZ"]` },
  { name: "multiline basic string", value: `["${PACKAGE}", "line\nbreak"]` },
  { name: "missing args", value: null },
] as const;

describe("writeTomlStdioServer compatibility matrix", () => {
  let tempDir: string;
  let configPath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "ctx7-toml-editor-"));
    configPath = join(tempDir, "config.toml");
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  test.each(rotations)("rotates API key: $name", async ({ source, pin }) => {
    await writeFile(configPath, source, "utf-8");

    expect(await writeTomlStdioServer(writable(configPath), "context7", "NEW")).toBe(true);
    const eol = source.includes("\r\n") ? "\r\n" : "\n";
    const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
    expect(await readFile(configPath, "utf-8")).toBe(
      `${bom}[mcp_servers.context7]${eol}command = "npx"${eol}args = ["-y","${PACKAGE}${pin}","--api-key","NEW"]${eol}`
    );
  });

  test.each(mutations)("changes API key shape: $name", async ({ args, apiKey, expectedArgs }) => {
    const source = `[mcp_servers.context7]\ncommand = "npx"\nargs = ${args}\ncwd = "/keep"\n`;
    await writeFile(configPath, source, "utf-8");

    expect(await writeTomlStdioServer(writable(configPath), "context7", apiKey)).toBe(true);
    expect(await readFile(configPath, "utf-8")).toBe(
      `[mcp_servers.context7]\ncommand = "npx"\nargs = ${expectedArgs}\n`
    );
  });

  test.each(["2", "next", "^2.0.0", "~1.2"])(
    "retains the package selector %s",
    async (selector) => {
      const spec = `${PACKAGE}@${selector}`;
      await writeFile(configPath, `[mcp_servers.context7]\nargs = ["${spec}"]\n`);
      await writeTomlStdioServer(writable(configPath), "context7", "NEW");
      expect(await readFile(configPath, "utf-8")).toContain(
        `args = ["-y","${spec}","--api-key","NEW"]`
      );
    }
  );

  test.each([
    'cwd = "/custom"',
    'env_vars = ["PATH"]',
    "tool_timeout_sec = 120",
    "enabled = false",
  ])("warns when dropping %s", async (setting) => {
    await writeFile(
      configPath,
      `[mcp_servers.context7]\ncommand = "npx"\nargs = ["-y","${PACKAGE}"]\n${setting}\n`
    );
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    try {
      await writeTomlStdioServer(writable(configPath), "context7", "NEW");
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  test.each(serverSettings)("drops $name", async ({ suffix }) => {
    await writeFile(configPath, `[mcp_servers.context7]\nargs = ["${PACKAGE}"]\n${suffix}`);
    await writeTomlStdioServer(writable(configPath), "context7", "NEW");
    expect(await readFile(configPath, "utf-8")).toBe(
      `[mcp_servers.context7]\ncommand = "npx"\nargs = ["-y","${PACKAGE}","--api-key","NEW"]\n`
    );
  });

  test("drops a wrapper, extra flags and a separate quoted environment table", async () => {
    const other = '[mcp_servers.other]\ncommand = "keep"\n';
    await writeFile(
      configPath,
      `[mcp_servers.context7]
command = "/bin/sh"
args = ["-c", "${PACKAGE}@1.2.3", "--extra"]
${other}[mcp_servers."context7".env]
CONTEXT7_API_URL = "https://example.invalid/api"
`
    );
    await writeTomlStdioServer(writable(configPath), "context7", "NEW");
    expect(await readFile(configPath, "utf-8")).toBe(
      `[mcp_servers.context7]\ncommand = "npx"\nargs = ["-y","${PACKAGE}@1.2.3","--api-key","NEW"]\n${other}`
    );
  });

  test.each(['"""', "'''"])("preserves multiline instructions delimited by %s", async (quote) => {
    const instructions = `developer_instructions = ${quote}\nUse project conventions.\nKeep tests current.\n${quote}\n`;
    await writeFile(configPath, instructions + `[mcp_servers.context7]\nargs = ["${PACKAGE}"]\n`);
    expect(await writeTomlStdioServer(writable(configPath), "context7", "NEW")).toBe(true);
    expect(await readFile(configPath, "utf-8")).toBe(
      instructions +
        `[mcp_servers.context7]\ncommand = "npx"\nargs = ["-y","${PACKAGE}","--api-key","NEW"]\n`
    );
  });

  test.each(preservationVariants)(
    "preserves surrounding TOML byte-for-byte: $name",
    async ({ suffix }) => {
      const lineEnding = suffix.includes("\r\n") ? "\r\n" : "\n";
      const source = `model = "gpt-5"${lineEnding}[mcp_servers.context7]${lineEnding}args = ["${PACKAGE}", "--api-key", "OLD"]${lineEnding}${suffix}`;
      await writeFile(configPath, source, "utf-8");

      expect(await writeTomlStdioServer(writable(configPath), "context7", "NEW")).toBe(true);
      expect(await readFile(configPath, "utf-8")).toBe(
        `model = "gpt-5"${lineEnding}[mcp_servers.context7]${lineEnding}command = "npx"${lineEnding}args = ["-y","${PACKAGE}","--api-key","NEW"]${lineEnding}${suffix}`
      );
    }
  );

  test.each(absentTargets)(
    "appends a verified server without changing existing text: $name",
    async ({ source }) => {
      if (source !== undefined) await writeFile(configPath, source, "utf-8");

      expect(await writeTomlStdioServer(writable(configPath), "context7", "NEW")).toBe(false);
      const prefix = source ? source.trimEnd() + "\n\n" : "";
      expect(await readFile(configPath, "utf-8")).toBe(
        prefix +
          `[mcp_servers.context7]\ncommand = "npx"\nargs = ["-y","${PACKAGE}","--api-key","NEW"]\n`
      );
    }
  );

  test("reports an unsafe rewrite when only the generated TOML is invalid", async () => {
    const source = `developer_instructions = """
[mcp_servers.context7]
"""
[mcp_servers.context7]
args = ["${PACKAGE}"]
`;
    await writeFile(configPath, source);
    await expect(writeTomlStdioServer(writable(configPath), "context7", "NEW")).rejects.toThrow(
      /^Cannot safely replace the Context7 TOML server$/
    );
    expect(await readFile(configPath, "utf-8")).toBe(source);
  });

  test.each(unsafeTargets)(
    "fails closed for an unsafe existing target: $name",
    async ({ source }) => {
      await writeFile(configPath, source, "utf-8");

      await expect(writeTomlStdioServer(writable(configPath), "context7", "NEW")).rejects.toThrow();
      expect(await readFile(configPath, "utf-8")).toBe(source);
    }
  );

  test.each(invalidArgs)("fails closed: $name", async ({ value }) => {
    const source =
      value === null
        ? `[mcp_servers.context7]\ncommand = "custom-wrapper"\n`
        : `[mcp_servers.context7]\ncommand = "npx"\nargs = ${value}\n`;
    await writeFile(configPath, source, "utf-8");

    await expect(writeTomlStdioServer(writable(configPath), "context7", "NEW")).rejects.toThrow();
    expect(await readFile(configPath, "utf-8")).toBe(source);
  });
});
