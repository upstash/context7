import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { inspect } from "node:util";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";

const originalDispatcher = getGlobalDispatcher();
const proxied: string[] = [];
let proxyUrl: string;
let originUrl: string;
let originPort: number;
let remoteUrl: string;
const invalidProxyUrl = "http://user:secret#1@proxy.example.com:8080";

// A tunneling proxy, like a corporate one: it records each CONNECT and relays it to the
// local origin, so a made-up host name answers only when the request went through the proxy.
const proxy = http.createServer((_req, res) => res.writeHead(405).end());
proxy.on("connect", (req, socket, head) => {
  proxied.push(req.url ?? "");
  const upstream = net.connect(originPort, "127.0.0.1", () => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    upstream.write(head);
    upstream.pipe(socket).pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
});
const origin = http.createServer((_req, res) => res.end("ok"));

const listen = (server: http.Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    )
  );

beforeAll(async () => {
  proxyUrl = await listen(proxy);
  originUrl = await listen(origin);
  originPort = Number(new URL(originUrl).port);
  remoteUrl = `http://context7.proxy-test.invalid:${originPort}`;
});

afterEach(() => {
  setGlobalDispatcher(originalDispatcher);
  vi.doUnmock("undici");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  proxied.length = 0;
});

afterAll(() => {
  proxy.close();
  origin.close();
});

/** api.ts reads the proxy variables once, on import. */
async function loadApi(values: Record<string, string>) {
  for (const name of [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "NO_PROXY",
    "no_proxy",
    "NODE_EXTRA_CA_CERTS",
  ]) {
    vi.stubEnv(name, values[name]);
  }
  vi.resetModules();
  await import("../src/lib/api.js");
}

const get = async (url: string) => (await fetch(`${url}/x`)).text();

describe("proxy settings", () => {
  test.each(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"])(
    "sends fetch through %s",
    async (name) => {
      await loadApi({ [name]: proxyUrl });

      expect(await get(remoteUrl)).toBe("ok");
      expect(proxied).toEqual([new URL(remoteUrl).host]);
    }
  );

  test("reads the lowercase variable when the uppercase one is empty", async () => {
    await loadApi({ HTTPS_PROXY: "", HTTP_PROXY: "", https_proxy: proxyUrl });

    expect(await get(remoteUrl)).toBe("ok");
    expect(proxied).toEqual([new URL(remoteUrl).host]);
  });

  test.each([
    { NO_PROXY: "proxy-test.invalid" },
    { NO_PROXY: "", no_proxy: "proxy-test.invalid" },
    { NO_PROXY: "*" },
  ])("connects directly with %o", async (noProxy) => {
    await loadApi({ HTTPS_PROXY: proxyUrl, ...noProxy });

    await expect(get(remoteUrl)).rejects.toThrow();
    expect(proxied).toEqual([]);
  });

  test("connects directly to loopback hosts", async () => {
    await loadApi({ HTTPS_PROXY: proxyUrl, NO_PROXY: "corp.example.com" });

    expect(await get(originUrl)).toBe("ok");
    expect(await get(originUrl.replace("127.0.0.1", "localhost"))).toBe("ok");
    expect(proxied).toEqual([]);
  });

  test("reports an invalid proxy URL without printing it", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await loadApi({ HTTPS_PROXY: invalidProxyUrl });

    expect(error).toHaveBeenCalledOnce();
    expect(inspect(error.mock.calls[0])).toContain("Failed to configure proxy agent");
    expect(inspect(error.mock.calls[0])).not.toContain("secret");
  });

  // Deno, unlike Node, repeats the URL in the message of its "Invalid URL" error.
  test("does not print an error message that repeats the proxy URL", async () => {
    vi.doMock("undici", async (importActual) => ({
      ...(await importActual<typeof import("undici")>()),
      EnvHttpProxyAgent: class {
        constructor() {
          throw new TypeError(`Invalid URL: '${invalidProxyUrl}'`);
        }
      },
    }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await loadApi({ HTTPS_PROXY: invalidProxyUrl });

    expect(error).toHaveBeenCalledOnce();
    expect(inspect(error.mock.calls[0])).toContain("Failed to configure proxy agent");
    expect(inspect(error.mock.calls[0])).not.toContain("secret");
  });
});
