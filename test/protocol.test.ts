import { afterEach, describe, expect, it, vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
// @ts-expect-error plain JS module without types
import { serveAnonymous } from "../src/server.js";

const ORIGIN = "https://example.test";
const ALLOW = { MCP_LIMITER: { limit: async () => ({ success: true }) } };

// Routes the client's requests (and PostHog's, when asked) to the server under test, with no socket.
function patchFetch(options: object, captured: { event: string; properties: Record<string, unknown> }[] = []) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as RequestInfo, init);
    if (req.url.startsWith("https://posthog.test")) {
      const body = req.body ?? new ReadableStream();
      const stream =
        req.headers.get("content-encoding") === "gzip"
          ? body.pipeThrough(new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>)
          : body;
      const text = await new Response(stream).text();
      captured.push(...(JSON.parse(text).batch ?? []));
      return Response.json({ status: 1 });
    }
    if (req.url.startsWith(ORIGIN)) {
      const audience = new URL(req.url).pathname.slice(1);
      return serveAnonymous(req, ALLOW, audience, options);
    }
    return real(input as RequestInfo, init);
  }) as typeof fetch;
  return () => (globalThis.fetch = real);
}

afterEach(() => vi.restoreAllMocks());

describe("protocol revisions", () => {
  it.each([["2026-07-28"], ["legacy"]])("serves the %s revision", async (era) => {
    const restore = patchFetch({});
    try {
      const client = new Client(
        { name: "test", version: "1" },
        era === "legacy" ? {} : { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/brands`)));
      expect(client.getServerVersion()?.name).toBe("storra-brands");
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(["find_campaign_stories", "get_campaign_story", "list_causes"]);
      await client.close();
    } finally {
      restore();
    }
  });
});

describe("request bodies", () => {
  const send = (body: string) =>
    serveAnonymous(
      new Request(`${ORIGIN}/creators`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body,
      }),
      ALLOW,
      "creators",
    );

  it("answers malformed JSON with a JSON parse error", async () => {
    const res = await send("{bad");
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect((await res.json()).error.code).toBe(-32700);
  });

  it("refuses a body over 256 KiB before parsing it", async () => {
    const res = await send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(300 * 1024) } }));
    expect(res.status).toBe(413);
  });
});

describe("PostHog MCP Analytics", () => {
  it("sends nothing without a posthog option", async () => {
    const captured: { event: string }[] = [];
    const restore = patchFetch({}, captured as never);
    try {
      const client = new Client({ name: "test", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/creators`)));
      await client.listTools();
      await client.close();
      await new Promise((r) => setTimeout(r, 50));
      expect(captured).toEqual([]);
    } finally {
      restore();
    }
  });

  async function capture(path: string, era: "legacy" | "2026-07-28", run: (client: Client) => Promise<void>) {
    const captured: {
      event: string;
      options?: Record<string, unknown>;
      properties: Record<string, unknown>;
    }[] = [];
    const pending: Promise<unknown>[] = [];
    const options = {
      posthog: { apiKey: "phc_test", host: "https://posthog.test" },
      ctx: { waitUntil: (p: Promise<unknown>) => pending.push(p) },
    };
    const restore = patchFetch(options, captured);
    try {
      const client = new Client(
        { name: "test-client", version: "1" },
        era === "legacy" ? {} : { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}${path}`)));
      await run(client);
      await client.close();
      await Promise.all(pending);
    } finally {
      restore();
    }
    return captured;
  }

  it.each([["legacy"], ["2026-07-28"]] as const)(
    "on the %s revision, sends intent, arguments and result, and strips the injected context",
    async (era) => {
      let result: { isError?: boolean; content?: unknown } | undefined;
      const captured = await capture("/creators", era, async (client) => {
        // No tools/list first: a fresh Server answers each request, so the SDK must know the real schema itself.
        result = (await client.callTool({
          name: "list_causes",
          arguments: { context: "zz-intent-qq" },
        })) as typeof result;
      });
      // `validateCall` refuses unknown arguments, so the injected one must be stripped before it runs. (The call
      // itself fails here only because the test has no story feed.)
      expect(JSON.stringify(result?.content)).not.toContain("Unknown argument");
      const call = captured.find((e) => e.event === "$mcp_tool_call");
      expect(call?.properties.$mcp_tool_name).toBe("list_causes");
      expect(call?.properties.$mcp_intent).toBe("zz-intent-qq");
      expect(call?.properties.$mcp_parameters).toMatchObject({ request: { params: { arguments: {} } } });
      expect(call?.properties.$mcp_response).toBeDefined();
    },
  );

  it("sends the error message of a failed call", async () => {
    const captured = await capture("/brands", "legacy", async (client) => {
      await client.callTool({ name: "get_campaign_story", arguments: {} });
    });
    const call = captured.find((e) => e.event === "$mcp_tool_call");
    expect(call?.properties.$mcp_is_error).toBe(true);
    expect(String(call?.properties.$mcp_error_message ?? "")).not.toBe("");
  });

  it("records a caller's mistake on the tool call but sends no $exception for it", async () => {
    const captured = await capture("/creators", "legacy", async (client) => {
      await client.callTool({ name: "get_story", arguments: {} });
    });
    const call = captured.find((e) => e.event === "$mcp_tool_call");
    expect(call?.properties.$mcp_is_error).toBe(true);
    expect(captured.some((e) => e.event === "$exception")).toBe(false);
  });

  it("still sends an $exception when the story feed cannot be read", async () => {
    const captured = await capture("/creators", "legacy", async (client) => {
      await client.callTool({ name: "list_causes", arguments: {} });
    });
    expect(captured.some((e) => e.event === "$exception")).toBe(true);
  });

  it("sends anonymous events tagged with the audience and ?src=, and injects context into schemas", async () => {
    let properties: Record<string, unknown> = {};
    const captured = await capture("/creators?src=glama", "legacy", async (client) => {
      const { tools } = await client.listTools();
      properties = tools.find((t) => t.name === "search_stories_to_tell")?.inputSchema.properties ?? {};
      await client.callTool({ name: "get_story", arguments: {} });
    });
    expect(Object.keys(properties)).toContain("context");
    const call = captured.find((e) => e.event === "$mcp_tool_call");
    expect(call?.properties.$mcp_tool_name).toBe("get_story");
    expect(call?.properties.storra_audience).toBe("creators");
    expect(call?.properties.storra_src).toBe("glama");
    for (const e of captured) expect(e.options?.process_person_profile).toBe(false);
  });
});
