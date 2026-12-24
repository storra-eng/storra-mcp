/**
 * The anonymous Storra story servers: "Storra for Creators" and "Storra for Brands", served at
 * https://mcp.getstorra.com/creators and /brands.
 *
 * They answer from the public story export on cdn.getstorra.com, so they need no sign-in and no database: every story
 * they return is already public on getstorra.com. Stateless streamable HTTP: a fresh Server and transport per
 * request, JSON responses, no sessions, so nothing is held between requests and any isolate can answer any call.
 * Built on the official MCP SDK v2 (`@modelcontextprotocol/server`): both protocol revisions are served, the 2025
 * one (`initialize`) and 2026-07-28 (`server/discover`, no handshake).
 *
 * `serveAnonymous` is the entry point a Worker calls once it has picked the audience from the URL. Pass
 * `{ ctx, posthog: { apiKey, host } }` to also send each call to PostHog MCP Analytics; without `posthog`, nothing is
 * sent anywhere (the standalone worker in this repo passes none).
 */

import {
  createMcpHandler,
  isLegacyRequest,
  readRequestBody,
  Server,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { instrument, PostHog } from "@posthog/mcp";

import {
  MCP_AUDIENCE_CONFIG,
  MCP_SERVER_VERSION,
} from "./audiences.ts";
import {
  FeedUnavailableError,
  loadFeed,
} from "./feed.ts";
import { runTool, toolDefinitions, validateCall } from "./tools.ts";
import { srcTag } from "./srcTag.ts";
import { isAnthropicEgress } from "./sharedEgress.ts";
import { limiterKey } from "./limiterKey.ts";

/** The most messages one JSON-RPC batch may hold. */
export const MAX_BATCH_MESSAGES = 10;

/** The largest request body read. A real call is a few KB. */
export const MAX_BODY_BYTES = 256 * 1024;

// Per-isolate parsed copies (see FeedDeps.memo).
const memo = new Map();

/** The Cache API entry the feed is kept in: one per colo, shared by every isolate in it. */
const feedCache = {
  async match(key) {
    return caches.default.match(new Request(key));
  },
  async put(key, response) {
    await caches.default.put(new Request(key), response);
  },
  async delete(key) {
    return caches.default.delete(new Request(key));
  },
};

function record(env, audience, fields) {
  // One JSON line per call into Workers Logs, always; Analytics Engine too once the binding exists.
  console.log(JSON.stringify({ evt: "mcp_call", audience, ...fields }));
  // Analytics Engine is the queryable record of tool use (the repo's observability rule). A write never throws on a
  // missing binding in dev, and must never fail the call.
  try {
    env.MCP_ANALYTICS?.writeDataPoint({
      indexes: [audience],
      blobs: [
        fields.kind,
        fields.tool ?? "",
        fields.cache ?? "",
        fields.outcome,
        fields.src ?? "",
      ],
      // double1 result count, double2 total ms, double3 copy age s, double4 feed load ms (cache or CDN), double5 search ms
      doubles: [
        fields.resultCount ?? 0,
        fields.durationMs ?? 0,
        fields.ageSeconds ?? 0,
        fields.feedMs ?? 0,
        fields.searchMs ?? 0,
      ],
    });
  } catch {
    // Observability must not break a request.
  }
}

function buildServer(env, audience, src, callerErrors) {
  const config = MCP_AUDIENCE_CONFIG[audience];
  // On Workers the SDK picks the @cfworker/json-schema validator itself (its `workerd` export): the default one
  // compiles with `new Function`, which Workers block.
  const server = new Server(
    { name: config.name, title: config.title, version: MCP_SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: config.instructions },
  );

  server.setRequestHandler("tools/list", async () => {
    record(env, audience, { kind: "tools/list", outcome: "ok", src });
    return { tools: toolDefinitions(audience) };
  });

  server.setRequestHandler("tools/call", async (request) => {
    const started = Date.now();
    const { name, arguments: args } = request.params;
    const invalid = validateCall(audience, name, args);
    if (invalid) {
      record(env, audience, { kind: "tools/call", tool: name, outcome: "invalid", src, durationMs: Date.now() - started });
      callerErrors?.add(invalid);
      return { isError: true, content: [{ type: "text", text: invalid }] };
    }
    let loaded;
    const feedStarted = Date.now();
    try {
      loaded = await loadFeed(
        { fetch: (...a) => fetch(...a), cache: feedCache, now: Date.now, memo, origin: env.FEED_CDN_ORIGIN || undefined },
        audience,
      );
    } catch (e) {
      const message =
        e instanceof FeedUnavailableError
          ? e.message
          : `The ${audience} story feed could not be read.`;
      record(env, audience, {
        kind: "tools/call",
        tool: name,
        src,
        outcome: "feed_unavailable",
        feedMs: Date.now() - feedStarted,
        durationMs: Date.now() - started,
      });
      return { isError: true, content: [{ type: "text", text: message }] };
    }
    const feedMs = Date.now() - feedStarted;
    const searchStarted = Date.now();
    const outcome = runTool(audience, name, args, loaded.feed);
    record(env, audience, {
      kind: "tools/call",
      tool: name,
      src,
      cache: loaded.cacheStatus,
      outcome: outcome.ok ? "ok" : "tool_error",
      resultCount: outcome.ok ? outcome.resultCount : 0,
      ageSeconds: loaded.ageSeconds,
      feedMs,
      searchMs: Date.now() - searchStarted,
      durationMs: Date.now() - started,
    });
    if (!outcome.ok) {
      callerErrors?.add(outcome.message);
      return { isError: true, content: [{ type: "text", text: outcome.message }] };
    }
    return { content: [{ type: "text", text: JSON.stringify(outcome.result) }] };
  });

  return server;
}

function jsonRpcError(status, code, message, headers) {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }),
    { status, headers: { "Content-Type": "application/json", ...headers } },
  );
}

// A client must keep a Worker alive for the flush, so analytics need `ctx.waitUntil`.
let warnedNoWaitUntil = false;
function analyticsFor(options) {
  const cfg = options?.posthog;
  if (!cfg?.apiKey || !cfg?.host) return null;
  if (typeof options?.ctx?.waitUntil !== "function") {
    if (!warnedNoWaitUntil) {
      warnedNoWaitUntil = true;
      console.warn("[mcp-analytics] posthog is configured but ctx.waitUntil is missing: no events are sent");
    }
    return null;
  }
  return new PostHog(cfg.apiKey, { host: cfg.host, flushAt: 20, flushInterval: 0 });
}

// PostHog's defaults, as `npx @posthog/wizard mcp-analytics` sets them up: intent (an injected `context` argument),
// conversation ids, error messages, exception capture, and tool arguments and results. The servers are anonymous, so
// events carry no identity and PostHog makes no person for them. A fresh Server answers each request, so
// `resolveOriginalTool` tells the SDK each tool's real schema and it strips the arguments it injected before the call
// reaches `validateCall`, which refuses unknown ones. Returns the handle whose `flush()` sends what was captured.
// A call that failed because of what the caller sent (bad arguments, an unknown slug) is the tool answering, not a
// fault: its `$mcp_tool_call` still records the error, but its `$exception` sibling is dropped so directory health
// checks probing `get_story` with "test" or "github" do not fill error tracking. A feed that cannot be read still
// raises one. `callerErrors` holds this request's caller-error messages, which the SDK copies into the exception.
function instrumentServer(server, posthog, audience, src, callerErrors) {
  try {
    return instrument(server, posthog, {
      eventProperties: () => ({ storra_audience: audience, storra_src: src || null }),
      beforeSend: (event) => (isCallerErrorException(event, callerErrors) ? null : event),
      resolveOriginalTool: (name) => toolDefinitions(audience).find((t) => t.name === name),
    });
  } catch (e) {
    console.error("[mcp-analytics] instrument failed", e);
    return null;
  }
}

export function isCallerErrorException(event, callerErrors) {
  if (event?.event !== "$exception" || !callerErrors?.size) return false;
  const list = event.properties?.$exception_list;
  return Array.isArray(list) && list.length > 0 && list.every((x) => callerErrors.has(x?.value));
}

// Runs `onClosed`, then flushes, once the response body has been sent (the SDK records a call when its result is
// written) or the client goes away (the request's abort signal). Every reply here is JSON, so the body is complete
// when the response is returned; there is no timer to clear. `analytics.flush()` waits for captures still in the
// SDK's pipeline before flushing the client, so nothing is lost when the isolate is frozen after `waitUntil`.
function afterResponse(response, { analytics, ctx, signal, onClosed }) {
  if (!analytics && !onClosed) return response;
  let done;
  const closed = new Promise((r) => (done = r));
  signal?.addEventListener("abort", () => done(), { once: true });
  const body = response.body
    ? response.body.pipeThrough(new TransformStream({ flush: () => done(), cancel: () => done() }))
    : (done(), null);
  const finished = closed
    .then(() => onClosed?.())
    .then(() => analytics?.flush())
    .catch((e) => console.error("[mcp-analytics] flush failed", e));
  ctx?.waitUntil?.(finished);
  return new Response(body, response);
}

// With analytics on, @posthog/mcp puts a session token in the `initialize` reply's Mcp-Session-Id header and reads it
// back from later requests, so a 2025 client's calls group into one PostHog session. It is an analytics label, not a
// server session (nothing is held), and a client can forge it, so its client name is self-reported.

// One request's state, looked up by the server factory: the handler for the 2026-07-28 revision is built once per
// audience, and the SDK hands the factory the Request it was given.
const perRequest = new WeakMap();
const modernHandlers = new Map();

function modernHandler(audience) {
  let handler = modernHandlers.get(audience);
  if (!handler) {
    // No listChanged, so `subscriptions/listen` is refused rather than held open.
    handler = createMcpHandler((ctx) => perRequest.get(ctx.requestInfo)(), { responseMode: "json", maxSubscriptions: 0 });
    modernHandlers.set(audience, handler);
  }
  return handler;
}

/**
 * Answers one MCP request for `audience`. `request` is already past routing, and counted once by the rate limiter;
 * `options.charge(n)` counts a batch's other messages and returns the refusal, if any.
 */
export async function handleAnonymousMcp(request, env, audience, cors, options = {}) {
  if (request.method !== "POST") {
    // No standalone SSE stream and no session to delete: this server is stateless.
    return jsonRpcError(405, -32000, "Method not allowed: POST JSON-RPC requests to this URL.", {
      Allow: "POST, OPTIONS",
      ...cors,
    });
  }

  const src = srcTag(request.url);
  const read = await readRequestBody(request.clone(), MAX_BODY_BYTES);
  if (read.tooLarge) {
    record(env, audience, { kind: "body_too_large", outcome: "body_too_large", src });
    return jsonRpcError(413, -32600, "Request body too large.", cors);
  }
  let parsedBody;
  try {
    parsedBody = JSON.parse(read.text);
  } catch {
    parsedBody = undefined;
  }
  if (Array.isArray(parsedBody) && parsedBody.length > 1) {
    if (parsedBody.length > MAX_BATCH_MESSAGES) {
      record(env, audience, { kind: "batch_too_large", outcome: "batch_too_large", src });
      return jsonRpcError(400, -32600, `Invalid Request: a batch may hold at most ${MAX_BATCH_MESSAGES} messages.`, cors);
    }
    const refused = await options.charge?.(parsedBody.length - 1);
    if (refused) return refused;
  }

  const posthog = analyticsFor(options);
  let analytics = null;
  const callerErrors = posthog ? new Set() : undefined;
  const factory = () => {
    const server = buildServer(env, audience, src, callerErrors);
    if (posthog) analytics = instrumentServer(server, posthog, audience, src, callerErrors) ?? analytics;
    return server;
  };

  let response;
  let onClosed;
  // The SDK's own rule: an empty or unparseable body is 2025-era too, so its parse error comes back as JSON as well.
  if (await isLegacyRequest(request, parsedBody)) {
    // 2025-era traffic keeps the JSON responses it has always had (the SDK's own legacy leg streams SSE).
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = factory();
    await server.connect(transport);
    response = await transport.handleRequest(request, parsedBody === undefined ? {} : { parsedBody });
    // Torn down once the reply is sent, as the SDK's own stateless fallback does.
    onClosed = () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    };
  } else {
    perRequest.set(request, factory);
    response = await modernHandler(audience).fetch(request, { parsedBody });
  }
  const out = new Response(response.body, response);
  out.headers.set("Cache-Control", "no-store");
  for (const [name, value] of Object.entries(cors)) out.headers.set(name, value);
  return afterResponse(out, { analytics, ctx: options.ctx, signal: request.signal, onClosed });
}

export const RATE_LIMIT_PER_MINUTE = 60;

/** CORS for browser-based MCP clients. */
export function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    // `last-event-id` is how a browser client resumes a broken streamable-HTTP SSE stream, and it is not on the CORS
    // safelist, so omitting it fails the preflight.
    "Access-Control-Allow-Headers":
      // `mcp-method` and `mcp-name` are sent on every 2026-07-28 request.
      "authorization, content-type, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name, accept, last-event-id",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version, Retry-After",
    "Access-Control-Max-Age": "86400",
  };
}

/**
 * Counts the request against a rate limiter, then answers it. `env.MCP_LIMITER` is a Workers Rate Limiting binding (60 a
 * minute in production), keyed by `limiterKey`: an IPv4 address, or the /64 of an IPv6 one. Claude's connectors, whose
 * users all share a few addresses (see sharedEgress.ts), count against `env.MCP_SHARED_LIMITER` when it is bound: a much
 * higher ceiling, so one user cannot use up everyone's budget but a runaway client still stops. Without that binding
 * they count against `MCP_LIMITER`.
 *
 * Every JSON-RPC message costs one: the first before the body is read, the rest of a batch once it is parsed. A batch
 * may hold at most `MAX_BATCH_MESSAGES`. One that does not fit what is left of the minute is refused whole, and what it
 * was counted for stays counted.
 *
 * With no limiter bound, or one that fails, the answer is 503. A local run or a test that wants none passes
 * `{ allowUnlimited: true }`. (An in-memory counter would be per isolate and limit nothing.)
 */
export async function serveAnonymous(request, env, audience, options = {}) {
  const key = limiterKey(request.headers.get("cf-connecting-ip"));
  const shared = isAnthropicEgress(key);
  const limiter = (shared && env.MCP_SHARED_LIMITER) || env.MCP_LIMITER;
  const src = srcTag(request.url);
  if (!limiter && options.allowUnlimited !== true) {
    record(env, audience, { kind: "unconfigured", outcome: "unconfigured", src });
    return jsonRpcError(503, -32000, "Rate limiting is not configured.", corsHeaders());
  }

  // Counts `n` messages: null when the request may go on, the refusal when it may not.
  const charge = async (n) => {
    if (!limiter) return null;
    try {
      for (let i = 0; i < n; i++) {
        const { success } = await limiter.limit({ key });
        if (success) continue;
        record(env, audience, { kind: "rate_limited", outcome: "rate_limited", src });
        const perIp = limiter === env.MCP_LIMITER && !shared;
        return jsonRpcError(429, -32000, perIp ? `Rate limit exceeded: ${RATE_LIMIT_PER_MINUTE} requests a minute.` : "Rate limit exceeded.", {
          "Retry-After": "60",
          ...corsHeaders(),
        });
      }
      return null;
    } catch (e) {
      console.error("[rate-limit] limiter failed", e);
      record(env, audience, { kind: "limiter_error", outcome: "limiter_error", src });
      return jsonRpcError(503, -32000, "Rate limiting is unavailable.", corsHeaders());
    }
  };

  const refused = await charge(1);
  if (refused) return refused;
  return handleAnonymousMcp(request, env, audience, corsHeaders(), { ...options, charge });
}
