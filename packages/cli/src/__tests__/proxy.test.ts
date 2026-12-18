import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";

import { configureProxyFromEnv } from "../utils/proxy.js";

const originalDispatcher = getGlobalDispatcher();
const proxied: string[] = [];
let proxyUrl: string;
let originUrl: string;
let originPort: number;
let remoteUrl: string;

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
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  proxied.length = 0;
});

afterAll(() => {
  proxy.close();
  origin.close();
});

function stubProxyEnv(values: Record<string, string>) {
  for (const name of [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "NO_PROXY",
    "no_proxy",
  ]) {
    vi.stubEnv(name, values[name] ?? "");
  }
}

describe("configureProxyFromEnv", () => {
  test("leaves fetch alone when no proxy is set", async () => {
    stubProxyEnv({});

    expect(configureProxyFromEnv()).toBe(false);
    expect(await (await fetch(`${originUrl}/x`)).text()).toBe("ok");
  });

  test("sends fetch through HTTP_PROXY", async () => {
    stubProxyEnv({ HTTP_PROXY: proxyUrl });

    expect(configureProxyFromEnv()).toBe(true);
    expect(await (await fetch(`${remoteUrl}/x`)).text()).toBe("ok");
    expect(proxied).toEqual([new URL(remoteUrl).host]);
  });

  test("tunnels https through HTTPS_PROXY with CONNECT", async () => {
    stubProxyEnv({ HTTPS_PROXY: proxyUrl });

    expect(configureProxyFromEnv()).toBe(true);
    // The origin speaks plain http, so the TLS handshake inside the tunnel fails.
    await expect(fetch(`https://${new URL(remoteUrl).host}/x`)).rejects.toThrow();
    expect(proxied).toEqual([new URL(remoteUrl).host]);
  });

  test("connects directly to hosts in NO_PROXY", async () => {
    stubProxyEnv({ HTTP_PROXY: proxyUrl, NO_PROXY: "proxy-test.invalid" });

    expect(configureProxyFromEnv()).toBe(true);
    await expect(fetch(`${remoteUrl}/x`)).rejects.toThrow();
    expect(proxied).toEqual([]);
  });

  test("connects directly to every host when NO_PROXY is *", async () => {
    stubProxyEnv({ HTTP_PROXY: proxyUrl, NO_PROXY: "*" });

    expect(configureProxyFromEnv()).toBe(false);
    await expect(fetch(`${remoteUrl}/x`)).rejects.toThrow();
    expect(proxied).toEqual([]);
  });

  test("connects directly to loopback hosts", async () => {
    stubProxyEnv({ HTTP_PROXY: proxyUrl, NO_PROXY: "corp.internal" });

    expect(configureProxyFromEnv()).toBe(true);
    expect(await (await fetch(`${originUrl}/x`)).text()).toBe("ok");
    expect(await (await fetch(originUrl.replace("127.0.0.1", "localhost") + "/x")).text()).toBe(
      "ok"
    );
    expect(proxied).toEqual([]);
  });

  test("ignores an invalid proxy URL without printing it", () => {
    stubProxyEnv({ HTTPS_PROXY: "http://user:secret@[bad" });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(configureProxyFromEnv()).toBe(false);
    expect(error).toHaveBeenCalledOnce();
    expect(String(error.mock.calls[0][0])).toContain("expected http://host:port");
    expect(String(error.mock.calls[0][0])).not.toContain("secret");
  });
});
