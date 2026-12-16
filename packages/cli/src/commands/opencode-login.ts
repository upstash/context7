import { spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { isHostedDeployment } from "../utils/api.js";

// OpenCode can print "Authentication successful" for an anonymous connection.
// Check the public OAuth status, not that message or OpenCode's credential file.
function serverStatus(name: string) {
  const result = spawnSync("opencode", ["mcp", "auth", "list"], { encoding: "utf8" });
  if (result.status !== 0)
    throw new Error("Could not run 'opencode mcp auth list'. Check that OpenCode is installed.");
  const lines = stripVTControlCharacters(result.stdout).split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    const match = line.match(/(?:^|\s)(\S+) (not authenticated|authenticated|expired)\s*$/);
    if (match?.[1] !== name) continue;
    const url = lines[i + 1]?.trim().split(/\s+/).at(-1);
    if (url === "https://mcp.context7.com/mcp" || url === "https://mcp.context7.com/mcp/") {
      return { url, authenticated: match[2] === "authenticated" };
    }
  }
  throw new Error(
    `Could not find the hosted Context7 /mcp server named ${name} in 'opencode mcp auth list'. Check its name, URL and OAuth settings.`
  );
}

export function loginOpenCode(name: string) {
  if (!isHostedDeployment() || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name)) {
    throw new Error("Use --opencode with a hosted Context7 server name.");
  }
  if (process.env.OPENCODE_CONFIG_CONTENT) {
    throw new Error(
      "Cannot override an existing OPENCODE_CONFIG_CONTENT. Run from a terminal using your saved OpenCode config."
    );
  }
  const server = serverStatus(name);
  if (!server.authenticated) {
    // OpenCode scopes OAuth to the exact URL. Opt into the challenge for this
    // child only, without moving the running TUI to another endpoint.
    const entry = { type: "remote", url: server.url, headers: { "X-Context7-Auth": "oauth" } };
    console.log("Approve Context7 access in your browser.");
    const result = spawnSync("opencode", ["mcp", "auth", name], {
      env: { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { [name]: entry } }) },
      // Do not put OpenCode's temporary approval URL in the TUI conversation.
      stdio: process.stdout.isTTY ? "inherit" : "ignore",
    });
    if (result.status !== 0 || !serverStatus(name).authenticated) {
      throw new Error(
        "OpenCode did not confirm sign-in. Check browser approval or use a Context7 API key."
      );
    }
  }
  console.log("Signed in to Context7 in OpenCode. Reply “retry” in the same chat.");
}
