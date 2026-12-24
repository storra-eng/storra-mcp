import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module without types
import worker from "../src/worker.js";
// @ts-expect-error plain JS module without types
import { MAX_BATCH_MESSAGES, serveAnonymous } from "../src/server.js";

// A limiter that lets everything through.
const ALLOW = { MCP_LIMITER: { limit: async () => ({ success: true }) } };

const post = (path: string, method: string, params: object = {}) =>
  new Request(`https://example.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

describe("worker", () => {
  it.each([
    ["/creators", ["search_stories_to_tell", "get_story", "list_causes"]],
    ["/brands", ["find_campaign_stories", "get_campaign_story", "list_causes"]],
  ])("lists the %s tools", async (path, names) => {
    const res = await worker.fetch(post(path, "tools/list"), ALLOW);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const body = await res.json();
    expect(body.result.tools.map((t: { name: string }) => t.name)).toEqual(names);
  });

  it("answers initialize with the audience's server name", async () => {
    const res = await worker.fetch(
      post("/brands", "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      }),
      ALLOW,
    );
    const body = await res.json();
    expect(body.result.serverInfo.name).toBe("storra-brands");
  });

  it("refuses a request over the rate limit", async () => {
    const env = { MCP_LIMITER: { limit: async () => ({ success: false }) } };
    const res = await worker.fetch(post("/creators", "tools/list"), env);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
  });

  it("records a rate-limited call with its listing tag, like every other call", async () => {
    const points: { blobs: string[] }[] = [];
    const env = {
      MCP_LIMITER: { limit: async () => ({ success: false }) },
      MCP_ANALYTICS: { writeDataPoint: (p: { blobs: string[] }) => points.push(p) },
    };
    await worker.fetch(post("/creators?src=glama", "tools/list"), env);
    expect(points).toHaveLength(1);
    expect(points[0].blobs).toEqual(["rate_limited", "", "", "rate_limited", "glama"]);
  });

  it.each([
    ["160.79.106.35", "shared"],
    ["153.61.220.7", "shared"],
    ["203.0.113.9", "per-ip"],
  ])("counts %s against the %s limiter only", async (ip, expected) => {
    const calls: string[] = [];
    const limiter = (name: string) => ({
      limit: async ({ key }: { key: string }) => {
        calls.push(`${name} ${key}`);
        return { success: false };
      },
    });
    const req = post("/creators", "tools/list");
    req.headers.set("cf-connecting-ip", ip);
    const res = await worker.fetch(req, { MCP_LIMITER: limiter("per-ip"), MCP_SHARED_LIMITER: limiter("shared") });
    expect(res.status).toBe(429);
    expect(calls).toEqual([`${expected} ${ip}`]);
  });

  it("answers Claude's shared addresses past the per-IP limit", async () => {
    const env = {
      MCP_LIMITER: { limit: async () => ({ success: false }) },
      MCP_SHARED_LIMITER: { limit: async () => ({ success: true }) },
    };
    const req = post("/creators", "tools/list");
    req.headers.set("cf-connecting-ip", "160.79.106.35");
    expect((await worker.fetch(req, env)).status).toBe(200);
  });

  it("404s any other path", async () => {
    const res = await worker.fetch(post("/other", "tools/list"), ALLOW);
    expect(res.status).toBe(404);
  });
});

const list = (id = 1) => ({ jsonrpc: "2.0", id, method: "tools/list" });
const batch = (n: number) => Array.from({ length: n }, (_, i) => list(i + 1));

const request = (body: unknown, ip = "203.0.113.9") =>
  new Request("https://example.test/creators", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": ip,
    },
    body: JSON.stringify(body),
  });

/** Allows 60 of each key, as the production binding does, and says what it counted. */
function counting() {
  const counts: Record<string, number> = {};
  const limiter = {
    limit: async ({ key }: { key: string }) => ({ success: (counts[key] = (counts[key] ?? 0) + 1) <= 60 }),
  };
  return { counts, limiter };
}

/** Succeeds `successes` times, then throws. */
const failing = (successes: number) => ({
  limit: async () => {
    if (successes-- <= 0) throw new Error("binding down");
    return { success: true };
  },
});

describe("rate limiting", () => {
  it("counts every address in one IPv6 /64 together", async () => {
    const { limiter, counts } = counting();
    const statuses: number[] = [];
    for (let i = 1; i <= 300; i++)
      statuses.push((await serveAnonymous(request(list(), `2001:db8:1:2::${i.toString(16)}`), { MCP_LIMITER: limiter }, "creators")).status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(60);
    expect(statuses.filter((s) => s === 429)).toHaveLength(240);
    expect(Object.keys(counts)).toEqual(["2001:db8:1:2::/64"]);
  });

  it("counts each message of a batch", async () => {
    const { limiter, counts } = counting();
    const env = { MCP_LIMITER: limiter };
    for (let i = 1; i <= 6; i++) {
      const res = await serveAnonymous(request(batch(MAX_BATCH_MESSAGES)), env, "creators");
      expect(res.status).toBe(200);
      expect(await res.json()).toHaveLength(10);
      expect(counts["203.0.113.9"]).toBe(i * 10);
    }
    expect((await serveAnonymous(request(batch(10)), env, "creators")).status).toBe(429);
  });

  it("refuses a batch that runs out part-way", async () => {
    const { limiter } = counting();
    const env = { MCP_LIMITER: limiter };
    for (let i = 0; i < 55; i++) await serveAnonymous(request(list()), env, "creators");
    const res = await serveAnonymous(request(batch(10)), env, "creators");
    expect(res.status).toBe(429);
    expect((await res.json()).error.message).toMatch(/60 requests a minute/);
  });

  it("refuses a batch over the cap, for the cost of one message", async () => {
    const { limiter, counts } = counting();
    const points: { blobs: string[] }[] = [];
    const MCP_ANALYTICS = { writeDataPoint: (p: { blobs: string[] }) => points.push(p) };
    const res = await serveAnonymous(request(batch(11)), { MCP_LIMITER: limiter, MCP_ANALYTICS }, "creators");
    expect(points.map((p) => p.blobs[0])).toEqual(["batch_too_large"]);
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe(-32600);
    expect(counts["203.0.113.9"]).toBe(1);
  });

  it("answers 503 with no limiter, unless told to run without one", async () => {
    expect((await serveAnonymous(request(list()), {}, "creators")).status).toBe(503);
    expect((await serveAnonymous(request(list()), {}, "creators", { allowUnlimited: true })).status).toBe(200);
    expect((await serveAnonymous(request(batch(2)), {}, "creators", { allowUnlimited: true })).status).toBe(200);
  });

  it("counts Claude's shared addresses on the shared limiter, or the per-IP one when that is all there is", async () => {
    const own = counting();
    const shared = counting();
    const ip = "160.79.106.35";
    await serveAnonymous(request(list(), ip), { MCP_LIMITER: own.limiter }, "creators");
    expect(own.counts).toEqual({ [ip]: 1 });
    await serveAnonymous(request(list(), ip), { MCP_LIMITER: own.limiter, MCP_SHARED_LIMITER: shared.limiter }, "creators");
    expect(own.counts).toEqual({ [ip]: 1 });
    expect(shared.counts).toEqual({ [ip]: 1 });
  });

  it("answers 503 when the limiter fails, before or after the body is read", async () => {
    const points: { blobs: string[] }[] = [];
    const MCP_ANALYTICS = { writeDataPoint: (p: { blobs: string[] }) => points.push(p) };
    const first = await serveAnonymous(request(list()), { MCP_LIMITER: failing(0), MCP_ANALYTICS }, "creators");
    expect(first.status).toBe(503);
    expect(points.map((p) => p.blobs[0])).toEqual(["limiter_error"]);
    expect((await serveAnonymous(request(batch(2)), { MCP_LIMITER: failing(1) }, "creators")).status).toBe(503);
  });
});
