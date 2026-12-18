import { spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { isHostedDeployment } from "../utils/api.js";

// Keep the exact URL for OpenCode, including supported experimental flags.
function isHostedMcpUrl(value: string) {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || url.origin !== "https://mcp.context7.com" || url.username || url.password || url.hash)
    return false;
  if (url.pathname !== "/mcp" && url.pathname !== "/mcp/") return false;
  return [...url.searchParams].every(
    ([key, flag]) =>
      (key === "experimental" || key === "research_preview") && (flag === "1" || flag === "true")
  );
}

// OpenCode can print "Authentication successful" for an anonymous connection.
// Check the public OAuth status, not that message or OpenCode's credential file.
function serverStatus(name: string) {
  const result = spawnSync("opencode", ["mcp", "auth", "list"], { encoding: "utf8" });
  if (result.status !== 0)
    throw new Error("Could not run 'opencode mcp auth list'. Check that OpenCode is installed.");
  // No JSON mode in `mcp auth list`. Accept only a single unambiguous hosted entry.
  const lines = stripVTControlCharacters(result.stdout).split(/\r?\n/);
  let server: { url: string; authenticated: boolean } | undefined;
  for (const [i, line] of lines.entries()) {
    // OpenCode 1.19 prints a row marker, status icon, full name and state.
    const row = line.match(/^\s*[●▲◆■]\s+(\S+)\s+(.*?)\s*$/);
    if (!row) continue;
    const [, icon, label] = row;
    const authenticated = icon === "✓" && label === `${name} authenticated`;
    if (
      !authenticated &&
      !(icon === "✗" && label === `${name} not authenticated`) &&
      label !== `${name} expired`
    )
      continue;
    const url = lines[i + 1]?.match(/^\s*│?\s*(https:\/\/\S+)\s*$/)?.[1];
    if (server || !url || !isHostedMcpUrl(url)) {
      throw new Error(
        `Could not find a unique hosted Context7 /mcp URL for ${name}. Check 'opencode mcp auth list'.`
      );
    }
    server = { url, authenticated };
  }
  if (server) return server;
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
    const confirmed = result.status === 0 && serverStatus(name);
    if (!confirmed || !confirmed.authenticated || confirmed.url !== server.url) {
      throw new Error(
        "OpenCode did not confirm sign-in. Check browser approval or use a Context7 API key."
      );
    }
  }
  console.log("Signed in to Context7 in OpenCode. Reply “retry” in the same chat.");
}
