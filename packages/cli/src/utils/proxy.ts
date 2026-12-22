import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

/** Reads a variable in either case; an empty value does not hide the other spelling. */
const readEnv = (name: string): string =>
  process.env[name.toLowerCase()] || process.env[name.toUpperCase()] || "";

/** A proxy cannot reach this machine's loopback, so a local --base-url always connects directly. */
const LOOPBACK_HOSTS = "localhost,127.0.0.1,[::1]";

let proxyInUse = false;

/** Whether configureProxyFromEnv sent the CLI's requests through a proxy. */
export const isProxyInUse = (): boolean => proxyInUse;

/**
 * Node's global fetch ignores HTTP_PROXY, HTTPS_PROXY and NO_PROXY, and its own
 * NODE_USE_ENV_PROXY switch needs Node 22.21. When a proxy variable is set, route
 * every CLI request through undici's EnvHttpProxyAgent, which also honors NO_PROXY.
 */
export function configureProxyFromEnv(): boolean {
  const httpProxy = readEnv("http_proxy");
  const httpsProxy = readEnv("https_proxy");
  if (!httpProxy && !httpsProxy) return false;

  const noProxy = readEnv("no_proxy").trim();
  if (noProxy === "*") return false;

  try {
    setGlobalDispatcher(
      new EnvHttpProxyAgent({
        httpProxy,
        httpsProxy,
        noProxy: [noProxy, LOOPBACK_HOSTS].filter(Boolean).join(","),
      })
    );
    proxyInUse = true;
    return true;
  } catch (error) {
    // Name the problem, never the URL, which may hold credentials.
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      `Ignoring the proxy settings in HTTPS_PROXY or HTTP_PROXY: ${reason} (expected http://host:port)`
    );
    return false;
  }
}
