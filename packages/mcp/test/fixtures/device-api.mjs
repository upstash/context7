// Exercise the cloud-only stdio login without allowing the child to reach the network.
let clientId, releaseBlocked;
globalThis.fetch = async (input, init) => {
  const { pathname, searchParams } = new URL(input);
  if (pathname === "/api/oauth/device/code") {
    if (init.body.get("source") !== "mcp") return new Response(null, { status: 400 });
    clientId = init.body.get("client_id");
    return Response.json({ user_code: "BCDF-GHJK", device_code: "private", expires_in: 600 });
  }
  if (pathname === "/api/oauth/device/token") {
    const body = init.body;
    if (
      clientId &&
      body.get("device_code") === "private" &&
      body.get("client_id") === clientId &&
      body.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code"
    ) {
      return Response.json({ access_token: "ctx7sk-fixture" });
    }
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  }
  const auth = new Headers(init.headers).get("authorization");
  if (pathname === "/api/v2/mcp/experimental-tools") {
    return Response.json({
      all: false,
      tools: auth === "Bearer ctx7sk-fixture" ? ["code-tools"] : [],
    });
  }
  if (searchParams.get("query") === "burst") {
    return Response.json({ message: "Too many requests" }, { status: 429 });
  }
  if (auth === "Bearer ctx7sk-revoked") {
    return Response.json({ error: "invalid_api_key", message: "Invalid key" }, { status: 401 });
  }
  if (auth === "Bearer ctx7sk-fixture") {
    releaseBlocked?.();
    return new Response("Authorized docs");
  }
  if (searchParams.get("query") === "late-block") {
    await new Promise((resolve) => (releaseBlocked = resolve));
  }
  if (auth === "Bearer ctx7sk-explicit") return new Response("Explicit docs");
  return Response.json(
    { error: "Quota Exceeded", message: "Monthly quota exceeded." },
    {
      status: 429,
      headers: {
        "Context7-Quota-Tier": "anonymous",
        ...(searchParams.get("query") !== "control" &&
          (new Headers(init.headers).get("X-Context7-Lazy-Auth") === "1" ||
            searchParams.get("query") === "forced") && { "X-Context7-Lazy-Auth": "1" }),
      },
    }
  );
};
