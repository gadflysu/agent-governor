import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  Client,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnsupportedProtocolVersionError,
} from "@modelcontextprotocol/client";
import {
  runSearch,
  sanitizeQuery,
  buildEffectiveQuery,
  parseDomains,
  isAuthoritativeUrl,
} from "./websearch-codemode.mjs";

function getTestTempDir(prefix = "websearch-") {
  const localTmp = join(process.cwd(), ".tmp");
  if (!existsSync(localTmp)) {
    mkdirSync(localTmp, { recursive: true });
  }
  return mkdtempSync(join(localTmp, prefix));
}

const query = "climate policy";

function successfulResult(url, title = "Result") {
  return { structuredContent: { results: [{ url, title }] }, content: [] };
}

function harness(response, observe = () => {}) {
  let instances = 0;
  return {
    clientFactory(endpoint, headers, options) {
      observe({ endpoint, headers, options, instance: ++instances });
      return {
        client: {
          async connect() {},
          async callTool(call) {
            return typeof response === "function" ? response(call, instances) : response;
          },
          async close() {},
        },
        transport: {
          async terminateSession() {},
          async close() {},
        },
      };
    },
  };
}

test("all keyed adapters use exact MCP tools, arguments, headers, and auto negotiation", async () => {
  const cases = [
    {
      provider: "exa",
      env: { EXA_API_KEY: "exa-secret" },
      endpoint: "https://mcp.exa.ai/mcp",
      tool: "web_search_exa",
      args: { query, objective: query, numResults: 3 },
      headers: { "x-api-key": "exa-secret" },
      payload: { results: [{ url: "https://result.test/" }] },
    },
    {
      provider: "firecrawl",
      env: { FIRECRAWL_API_KEY: "fire-secret" },
      endpoint: "https://mcp.firecrawl.dev/v2/mcp",
      tool: "firecrawl_search",
      args: {
        query,
        limit: 3,
        sources: ["web"],
        domainTools: false,
        highlights: true,
      },
      headers: { Authorization: "Bearer fire-secret" },
      payload: { data: { web: [{ url: "https://result.test/" }] } },
    },
    {
      provider: "parallel",
      env: { PARALLEL_API_KEY: "parallel-secret" },
      endpoint: "https://search.parallel.ai/mcp",
      tool: "web_search",
      args: { objective: query, search_queries: [query] },
      headers: { Authorization: "Bearer parallel-secret" },
      payload: { results: [{ url: "https://result.test/" }] },
    },
    {
      provider: "tavily",
      env: { TAVILY_API_KEY: "tavily-secret" },
      endpoint: "https://mcp.tavily.com/mcp/",
      tool: "tavily_search",
      args: { query, max_results: 3, search_depth: "basic" },
      headers: { Authorization: "Bearer tavily-secret" },
      payload: { results: [{ url: "https://result.test/" }] },
    },
  ];

  for (const item of cases) {
    let observed;
    let call;
    const h = harness(
      { structuredContent: item.payload, content: [] },
      (value) => (observed = value),
    );
    const result = await runSearch(
      { query, provider: item.provider, numResults: 3 },
      {
        env: item.env,
        now: 1000,
        clientFactory: (endpoint, headers, options) => {
          const attempt = h.clientFactory(endpoint, headers, options);
          const original = attempt.client.callTool;
          attempt.client.callTool = async (toolCall) => {
            call = toolCall;
            return original(toolCall);
          };
          return attempt;
        },
      },
    );

    assert.ok(result.hits.length);
    assert.equal(observed.endpoint, item.endpoint);
    assert.deepEqual(observed.headers, item.headers);
    assert.deepEqual(observed.options, { versionNegotiation: { mode: "auto" } });
    assert.deepEqual(call, { name: item.tool, arguments: item.args });
  }
});

test("keyless headers follow contract and unsupported arguments stay absent", async () => {
  for (const provider of ["exa", "firecrawl", "parallel", "tavily"]) {
    let observed;
    let call;
    const payload = provider === "firecrawl"
      ? { structuredContent: { data: { web: [{ url: "https://result.test/" }] } } }
      : provider === "exa"
        ? { content: [{ type: "text", text: "Title: X\nURL: https://result.test/\nText: Exa." }] }
        : { structuredContent: { results: [{ url: "https://result.test/" }] } };
    const h = harness(payload, (value) => (observed = value));
    await runSearch(
      { query, provider },
      {
        env: {},
        now: 1000,
        clientFactory: (endpoint, headers, options) => {
          const attempt = h.clientFactory(endpoint, headers, options);
          const original = attempt.client.callTool;
          attempt.client.callTool = async (toolCall) => {
            call = toolCall;
            return original(toolCall);
          };
          return attempt;
        },
      },
    );
    assert.deepEqual(
      observed.headers,
      provider === "tavily" ? { "X-Tavily-Access-Mode": "keyless" } : {},
    );
    assert.ok(!("type" in call.arguments));
    assert.ok(!("contents" in call.arguments));
    assert.ok(!("mode" in call.arguments));
    assert.ok(!("advanced_settings" in call.arguments));
  }
});

test("Parallel preserves complete search expressions and domain constraints", async () => {
  const cases = [
    { query: "climate policy report", domains: ["a.test", "b.test"], excludeDomains: ["c.test"] },
    { query: "one two three four five six seven eight nine ten eleven twelve thirteen fourteen", domains: ["a.test", "b.test"], excludeDomains: ["c.test", "d.test"] },
    { query: "one two three four five six seven", domains: ["a.test"] },
    { query: "one two three four five six seven", excludeDomains: ["c.test"] },
    { query: "climate policy report (site:a.test OR site:b.test) -site:c.test" },
    { query: 'one two three four five "six seven eight"' },
    { query: "one two three four five six AND seven NOT eight OR nine" },
  ];

  for (const opts of cases) {
    const calls = [];
    const h = harness((call) => {
      calls.push(call);
      return successfulResult("https://a.test/result");
    });
    const result = await runSearch(
      { ...opts, provider: "parallel" },
      { env: {}, now: 1000, clientFactory: h.clientFactory },
    );
    const effective = buildEffectiveQuery(opts.query, opts.domains, opts.excludeDomains);
    assert.equal(result.hits.length, 1);
    assert.deepEqual(calls, [{
      name: "web_search",
      arguments: { objective: effective, search_queries: [effective] },
    }], opts.query);
  }
});

test("Parallel retains secondary keyword queries for plain searches", async () => {
  const cases = [
    {
      query: "one two three four five six seven eight nine ten eleven twelve thirteen",
      secondary: "seven eight nine ten eleven twelve",
    },
    {
      query: "one two and four five or seven not nine ten eleven twelve thirteen",
      secondary: "seven not nine ten eleven twelve",
    },
  ];
  for (const item of cases) {
    let call;
    const h = harness((value) => {
      call = value;
      return successfulResult("https://result.test/");
    });
    await runSearch(
      { query: item.query, provider: "parallel" },
      { env: {}, now: 1000, clientFactory: h.clientFactory },
    );
    assert.deepEqual(call.arguments, {
      objective: item.query,
      search_queries: [item.query, item.secondary],
    });
  }
});

test("Tavily maps depth values and count arguments are integers", async () => {
  for (const [type, depth] of [["auto", "basic"], ["fast", "fast"], ["deep", "advanced"]]) {
    let actual;
    const h = harness(successfulResult("https://tavily.test/"));
    await runSearch(
      { query, provider: "tavily", type, numResults: 2.9 },
      {
        env: {},
        clientFactory: (endpoint, headers, options) => {
          const attempt = h.clientFactory(endpoint, headers, options);
          attempt.client.callTool = async (call) => {
            actual = call;
            return successfulResult("https://tavily.test/");
          };
          return attempt;
        },
      },
    );
    assert.deepEqual(actual.arguments, {
      query,
      max_results: 2,
      search_depth: depth,
    });
  }
});

test("Exa text fallback normalizes and structured content takes precedence", async () => {
  const exa = await runSearch(
    { query, provider: "exa" },
    {
      env: {},
      now: 1,
      clientFactory: () => ({
        client: {
          async connect() {},
          async callTool() {
            return {
              content: [
                {
                  type: "text",
                  text: "Title: Exa\nURL: https://exa.test\nText: Grounded excerpt.",
                },
              ],
            };
          },
          async close() {},
        },
        transport: { async terminateSession() {}, async close() {} },
      }),
    },
  );
  assert.equal(exa.hits[0].content, "Grounded excerpt.");

  const parallel = await runSearch(
    { query, provider: "parallel" },
    {
      env: {},
      now: 1,
      clientFactory: () => ({
        client: {
          async connect() {},
          async callTool() {
            return {
              structuredContent: { results: [{ url: "https://structured.test" }] },
              content: [{ type: "text", text: "{\"results\":[{\"url\":\"https://text.test\"}]}" }],
            };
          },
          async close() {},
        },
        transport: { async terminateSession() {}, async close() {} },
      }),
    },
  );
  assert.equal(parallel.hits[0].url, "https://structured.test/");
});

test("Tavily cap markers with either isError value cool and fail over", async () => {
  for (const isError of [true, false]) {
    let fallbackCalls = 0;
    const result = await runSearch(
      { query, provider: "tavily" },
      {
        env: {},
        now: 1000,
        clientFactory: (endpoint) => ({
          client: {
            async connect() {},
            async callTool() {
              if (endpoint.includes("tavily")) {
                return {
                  isError,
                  content: [{ type: "text", text: "monthly_cap_reached_bonus_eligible" }],
                };
              }
              fallbackCalls++;
              return {
                content: [{ type: "text", text: "Title: ok\nURL: https://fallback.test\nText: ok" }],
              };
            },
            async close() {},
          },
          transport: { async terminateSession() {}, async close() {} },
        }),
      },
    );
    assert.equal(result.cooldowns.tavily, new Date(86_401_000).toISOString());
    assert.equal(fallbackCalls, 1);
  }
});

test("Tavily detects nested structured cap markers", async () => {
  let fallbackCalls = 0;
  const result = await runSearch(
    { query, provider: "tavily" },
    {
      env: {},
      now: 1000,
      clientFactory: (endpoint) => ({
        client: {
          async connect() {},
          async callTool() {
            if (endpoint.includes("tavily")) {
              return {
                isError: false,
                structuredContent: {
                  error: { details: { message: "monthly_cap_reached_bonus_eligible" } },
                },
              };
            }
            fallbackCalls++;
            return { structuredContent: { data: { web: [{ url: "https://fallback.test/" }] } } };
          },
          async close() {},
        },
        transport: { async terminateSession() {}, async close() {} },
      }),
    },
  );
  assert.equal(result.cooldowns.tavily, new Date(86_401_000).toISOString());
  assert.ok(fallbackCalls > 0);
});

test("cyclic structured content is inspected safely", async () => {
  const structuredContent = {
    results: [{ url: "https://cycle.test/" }],
  };
  structuredContent.self = structuredContent;

  const result = await runSearch(
    { query, provider: "tavily" },
    {
      env: {},
      clientFactory: () => ({
        client: {
          async connect() {},
          async callTool() { return { structuredContent }; },
          async close() {},
        },
        transport: { async terminateSession() {}, async close() {} },
      }),
    },
  );
  assert.equal(result.hits[0].url, "https://cycle.test/");
  assert.equal(result.cooldowns.tavily, undefined);
});

test("oversized structured content has a bounded number of property reads", async () => {
  let propertyReads = 0;
  const structuredContent = {
    results: [{ url: "https://bounded.test/" }],
  };
  for (let index = 0; index < 10_000; index++) {
    Object.defineProperty(structuredContent, `extra_${index}`, {
      enumerable: true,
      configurable: true,
      get() {
        propertyReads++;
        return "ordinary provider metadata";
      },
    });
  }

  const result = await runSearch(
    { query, provider: "tavily" },
    {
      env: {},
      clientFactory: () => ({
        client: {
          async connect() {},
          async callTool() { return { structuredContent }; },
          async close() {},
        },
        transport: { async terminateSession() {}, async close() {} },
      }),
    },
  );
  assert.equal(result.hits[0].url, "https://bounded.test/");
  assert.ok(propertyReads < 600);
});

test("Parallel publish_date is preserved", async () => {
  const date = "2026-01-02T03:04:05Z";
  const result = await runSearch(
    { query, provider: "parallel" },
    {
      env: {},
      clientFactory: () => ({
        client: {
          async connect() {},
          async callTool() {
            return {
              structuredContent: {
                results: [{ url: "https://parallel.test/", publish_date: date }],
              },
            };
          },
          async close() {},
        },
        transport: { async terminateSession() {}, async close() {} },
      }),
    },
  );
  assert.equal(result.hits[0].time.published, Date.parse(date));
});

test("retryable failures get one fresh client and cleanup each attempt", async () => {
  let calls = 0;
  let closes = 0;
  let transportsClosed = 0;
  let instances = 0;
  const failures = [
    new DOMException("", "AbortError"),
    new SdkError(SdkErrorCode.RequestTimeout, "timeout"),
    new SdkError(SdkErrorCode.InvalidResult, "invalid result"),
    new UnsupportedProtocolVersionError({
      requested: "unsupported",
      supported: ["2025-06-18"],
    }),
    new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "server error", {
      status: 503,
      statusText: "Unavailable",
    }),
    new ProtocolError(ProtocolErrorCode.ParseError, "bad frame"),
    new ProtocolError(ProtocolErrorCode.InternalError, "server fault"),
    new TypeError(),
  ];

  for (const failure of failures) {
    calls = 0;
    instances = 0;
    const result = await runSearch(
      { query, provider: "exa" },
      {
        env: {},
        now: 10,
        clientFactory: (endpoint) => {
          instances++;
          return {
            client: {
              async connect() {},
              async callTool() {
                if (endpoint.includes("exa")) {
                  calls++;
                  if (calls === 1) throw failure;
                  return successfulResult("https://retry.test/");
                }
                return {
                  structuredContent: { data: { web: [{ url: "https://next.test/" }] } },
                };
              },
              async close() { closes++; },
            },
            transport: {
              async terminateSession() {},
              async close() { transportsClosed++; },
            },
          };
        },
      },
    );
    assert.equal(calls, 2);
    assert.equal(instances, 2);
    assert.equal(result.hits[0].url, "https://retry.test/");
  }
  assert.equal(closes, failures.length * 2);
  assert.equal(transportsClosed, failures.length * 2);
});

test("unknown tool, invalid arguments, HTTP auth/client errors, and isError do not retry", async () => {
  const failures = [
    new ProtocolError(ProtocolErrorCode.MethodNotFound, "unknown tool"),
    new ProtocolError(ProtocolErrorCode.InvalidParams, "bad arguments"),
    new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "bad request", {
      status: 400,
      statusText: "Bad Request",
    }),
    new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, "unauthorized", {
      status: 401,
      statusText: "Unauthorized",
    }),
    new SdkHttpError(SdkErrorCode.ClientHttpForbidden, "forbidden", {
      status: 403,
      statusText: "Forbidden",
    }),
  ];
  for (const failure of failures) {
    let providerCalls = 0;
    let fallbackCalls = 0;
    const result = await runSearch(
      { query, provider: "exa" },
      {
        env: {},
        now: 10,
        clientFactory: (endpoint) => ({
          client: {
            async connect() {},
            async callTool() {
              if (endpoint.includes("exa")) {
                providerCalls++;
                throw failure;
              }
              fallbackCalls++;
              return { structuredContent: { data: { web: [{ url: "https://next.test/" }] } } };
            },
            async close() {},
          },
          transport: { async terminateSession() {}, async close() {} },
        }),
      },
    );
    assert.equal(providerCalls, 1);
    assert.equal(fallbackCalls, 1);
    assert.ok(result.hits.length);
  }

  let isErrorCalls = 0;
  await runSearch(
    { query, provider: "exa" },
    {
      env: {},
      clientFactory: (endpoint) => ({
        client: {
          async connect() {},
          async callTool() {
            if (endpoint.includes("exa")) {
              isErrorCalls++;
              return { isError: true, content: [{ type: "text", text: "tool failed" }] };
            }
            return { structuredContent: { data: { web: [{ url: "https://next.test/" }] } } };
          },
          async close() {},
        },
        transport: { async terminateSession() {}, async close() {} },
      }),
    },
  );
  assert.equal(isErrorCalls, 1);
});

test("429 Retry-After is persisted, then success makes the fallback sticky", async () => {
  const directory = getTestTempDir("websearch-");
  const sessionPath = join(directory, "session.json");
  try {
    const first = await runSearch(
      { query, provider: "exa", sessionPath },
      {
        env: { EXA_API_KEY: "credential-secret" },
        now: 1000,
        clientFactory: (endpoint) => ({
          client: {
            async connect() {},
            async callTool() {
              if (endpoint.includes("exa")) {
                throw new SdkHttpError(SdkErrorCode.ClientHttpUnexpectedContent, "rate limited", {
                  status: 429,
                  statusText: "Too Many Requests",
                });
              }
              return { structuredContent: { data: { web: [{ url: "https://ok.test/" }] } } };
            },
            async close() {},
          },
          transport: { async terminateSession() {}, async close() {} },
          retryAfter: () => "120",
        }),
      },
    );
    assert.equal(first.cooldowns.exa, new Date(121_000).toISOString());
    assert.equal(first.hits[0].url, "https://ok.test/");
    assert.ok(first.attempts.every((line) => !line.includes("credential-secret")));

    const second = await runSearch(
      { query, sessionPath },
      {
        env: {},
        now: 2000,
        clientFactory: (endpoint, headers, options) => {
          assert.ok(endpoint.includes("firecrawl"));
          return harness({
            structuredContent: { data: { web: [{ url: "https://sticky.test/" }] } },
          }).clientFactory(endpoint, headers, options);
        },
      },
    );
    assert.match(second.pick, /sticky firecrawl/);
    assert.ok(second.cooldowns.exa);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("429 HTTP-date Retry-After is converted to a cooldown deadline", async () => {
  const retryAt = new Date(181_000).toUTCString();
  const result = await runSearch(
    { query, provider: "exa" },
    {
      env: {},
      now: 1000,
      clientFactory: (endpoint) => ({
        client: {
          async connect() {},
          async callTool() {
            if (endpoint.includes("exa")) {
              throw new SdkHttpError(SdkErrorCode.ClientHttpUnexpectedContent, "rate limited", {
                status: 429,
                statusText: "Too Many Requests",
              });
            }
            return { structuredContent: { data: { web: [{ url: "https://fallback.test/" }] } } };
          },
          async close() {},
        },
        transport: { async terminateSession() {}, async close() {} },
        retryAfter: () => retryAt,
      }),
    },
  );
  assert.equal(result.cooldowns.exa, new Date(181_000).toISOString());
});

test("malformed and zero-result payloads fail over without retry", async () => {
  const payloads = [
    { structuredContent: { malformed: true } },
    { structuredContent: { results: [] } },
  ];
  for (const payload of payloads) {
    let providerCalls = 0;
    let fallbackCalls = 0;
    const result = await runSearch(
      { query, provider: "exa" },
      {
        env: {},
        now: 1,
        clientFactory: (endpoint) => ({
          client: {
            async connect() {},
            async callTool() {
              if (endpoint.includes("exa")) {
                providerCalls++;
                return payload;
              }
              fallbackCalls++;
              return { structuredContent: { data: { web: [{ url: "https://fallback.test/" }] } } };
            },
            async close() {},
          },
          transport: { async terminateSession() {}, async close() {} },
        }),
      },
    );
    assert.equal(providerCalls, 1);
    assert.equal(fallbackCalls, 1);
    assert.ok(result.hits.length);
  }
});

test("deduplication, unsafe URLs, and Markdown escaping remain bounded", async () => {
  const result = await runSearch(
    { query, provider: "parallel", numResults: 3 },
    {
      env: {},
      now: 1,
      clientFactory: () => ({
        client: {
          async connect() {},
          async callTool() {
            return {
              structuredContent: {
                results: [
                  { url: "javascript:bad", title: "bad" },
                  {
                    url: "https://safe.test/a(b)",
                    title: "<X> [safe] *bold*",
                    excerpts: ["First."],
                  },
                  { url: "https://safe.test/a(b)", content: "Second." },
                ],
              },
            };
          },
          async close() {},
        },
        transport: { async terminateSession() {}, async close() {} },
      }),
    },
  );
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0].content, "First. Second.");
  assert.match(result.sources[0], /&lt;X&gt; \\\[safe\\\] \\\*bold\\\*/);
});

test("cleanup failures never mask successful results or primary failures", async () => {
  const success = await runSearch(
    { query, provider: "exa" },
    {
      env: {},
      clientFactory: () => ({
        client: {
          async connect() {},
          async callTool() { return successfulResult("https://cleanup.test/"); },
          async close() { throw new Error("close failed"); },
        },
        transport: {
          async terminateSession() { throw new Error("terminate failed"); },
          async close() { throw new Error("transport close failed"); },
        },
      }),
    },
  );
  assert.equal(success.hits[0].url, "https://cleanup.test/");

  const failure = await runSearch(
    { query, provider: "exa" },
    {
      env: {},
      clientFactory: (endpoint) => ({
        client: {
          async connect() {},
          async callTool() {
            if (endpoint.includes("exa")) throw new TypeError();
            return {
              structuredContent: { data: { web: [{ url: "https://cleanup-fallback.test/" }] } },
            };
          },
          async close() { throw new Error("close failed"); },
        },
        transport: {
          async terminateSession() { throw new Error("terminate failed"); },
          async close() { throw new Error("transport close failed"); },
        },
      }),
    },
  );
  assert.equal(failure.hits[0].url, "https://cleanup-fallback.test/");
});

test("runtime contains no REST endpoints or hand-built protocol implementation", () => {
  const source = readFileSync(new URL("./websearch-codemode.ts", import.meta.url), "utf8");
  for (const forbidden of [
    "api.exa.ai/search",
    "api.firecrawl.dev",
    "api.parallel.ai/v1/search",
    "api.tavily.com/search",
    'JSON.stringify({"jsonrpc"',
    ".listTools(",
  ]) {
    assert.ok(!source.includes(forbidden), forbidden);
  }
});

test("official client completes a loopback Streamable HTTP call", async () => {
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    if (!body) {
      response.writeHead(405);
      response.end();
      return;
    }
    const message = JSON.parse(body);
    response.setHeader("content-type", "application/json");
    if (message.method === "server/discover") {
      response.writeHead(200);
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: "Method not found" },
      }));
      return;
    }
    if (message.method === "initialize") {
      response.writeHead(200);
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        },
      }));
      return;
    }
    if (message.method === "notifications/initialized") {
      response.writeHead(202);
      response.end();
      return;
    }
    if (message.method === "tools/call") {
      response.writeHead(200);
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [], structuredContent: { results: [{ url: "https://loopback-result.test" }] } },
      }));
      return;
    }
    response.writeHead(202);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const result = await runSearch(
      { query, provider: "exa" },
      {
        env: {},
        clientFactory: () => ({
          client: new Client(
            { name: "fixture-client", version: "1" },
            { versionNegotiation: { mode: "auto" } },
          ),
          transport: new StreamableHTTPClientTransport(
            new URL(`http://127.0.0.1:${port}/mcp`),
          ),
        }),
      },
    );
    assert.equal(result.hits[0].url, "https://loopback-result.test/");
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("built CLI all-cooling smoke prints JSON", () => {
  const directory = getTestTempDir("websearch-cli-");
  const sessionPath = join(directory, "session.json");
  try {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const cooldowns = Object.fromEntries(
      ["exa", "firecrawl", "parallel", "tavily"].map((provider) => [provider, until]),
    );
    writeFileSync(sessionPath, JSON.stringify({ sticky: null, cooldowns }));
    const bundle = new URL("./websearch-codemode.mjs", import.meta.url).pathname;
    const process = spawnSync(
      globalThis.process.execPath,
      [bundle, "--query", "all cooling", "--session", sessionPath],
      { encoding: "utf8" },
    );
    assert.equal(process.status, 0);
    const result = JSON.parse(process.stdout);
    assert.equal(result.hits.length, 0);
    assert.ok(result.attempts.some((line) => line.startsWith("all cooling until")));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("built CLI accepts inline assignments, mixed syntax, and last-option precedence", () => {
  const directory = getTestTempDir("websearch-cli-args-");
  const sessionPath = join(directory, "session.json");
  const bundle = new URL("./websearch-codemode.mjs", import.meta.url).pathname;
  const cliQuery = "climate topic=value=one";
  const cases = [
    { args: [`--query=${cliQuery}`, "--provider=exa"], provider: "exa", query: cliQuery },
    { args: ["--query", cliQuery, "--provider=parallel", "--freshness", "day"], provider: "parallel", query: cliQuery },
    { args: ["--query=old", "--query", cliQuery, "--provider=exa", "--provider", "tavily"], provider: "tavily", query: cliQuery },
    { args: ["--query", cliQuery, "--provider", "exa", "--provider=firecrawl"], provider: "firecrawl", query: cliQuery },
    { args: ["--query=--literal=value", "--provider=exa"], provider: "exa", query: "--literal=value" },
  ];
  try {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const cooldowns = Object.fromEntries(
      ["exa", "firecrawl", "parallel", "tavily"].map((provider) => [provider, until]),
    );
    writeFileSync(sessionPath, JSON.stringify({ sticky: null, cooldowns }));
    for (const item of cases) {
      const child = spawnSync(process.execPath, [bundle, "--session", sessionPath, ...item.args], {
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(child.status, 0, child.stderr);
      const result = JSON.parse(child.stdout);
      assert.equal(result.pick, `pick: pinned ${item.provider} (cooling; failover enabled)`);
      assert.ok(result.attempts.includes(`search: [${item.query}] via ${item.provider} -> skipped cooling`));
    }
    const emptyQuery = spawnSync(process.execPath, [
      bundle, "--session", sessionPath, "--query", "previous query", "--query=", "--provider=exa",
    ], { encoding: "utf8", timeout: 5000 });
    assert.equal(emptyQuery.status, 1);
    assert.match(emptyQuery.stderr, /query must be at least 2 chars/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("freshness parameter maps to engine-specific arguments without breaking default contract", async () => {
  let exaCall;
  const exaHarness = harness(
    { structuredContent: { results: [{ url: "https://result.test/" }] }, content: [] },
  );
  await runSearch(
    { query: "climate", provider: "exa", freshness: "month" },
    {
      env: {},
      now: 1_700_000_000_000,
      clientFactory: (endpoint, headers, options) => {
        const attempt = exaHarness.clientFactory(endpoint, headers, options);
        attempt.client.callTool = async (call) => {
          exaCall = call;
          return { structuredContent: { results: [{ url: "https://result.test/" }] }, content: [] };
        };
        return attempt;
      },
    },
  );
  assert.equal(exaCall.name, "web_search_exa");
  assert.equal(
    exaCall.arguments.startPublishedDate,
    new Date(1_700_000_000_000 - 30 * 24 * 3600 * 1000).toISOString(),
  );

  let tavilyCall;
  const tavilyHarness = harness(
    { structuredContent: { results: [{ url: "https://result.test/" }] }, content: [] },
  );
  await runSearch(
    { query: "climate", provider: "tavily", freshness: "week" },
    {
      env: {},
      now: 1_700_000_000_000,
      clientFactory: (endpoint, headers, options) => {
        const attempt = tavilyHarness.clientFactory(endpoint, headers, options);
        attempt.client.callTool = async (call) => {
          tavilyCall = call;
          return { structuredContent: { results: [{ url: "https://result.test/" }] }, content: [] };
        };
        return attempt;
      },
    },
  );
  assert.equal(tavilyCall.name, "tavily_search");
  assert.equal(tavilyCall.arguments.time_range, "week");
});

test("date extraction parses timestamps from URL paths and content prefixes", async () => {
  const h = harness({
    structuredContent: {
      results: [
        {
          url: "https://example.com/news/2026/10/02/headline.html",
          content: "Some news without explicit metadata date.",
        },
        {
          url: "https://example.com/article-20261003.html",
          content: "2026年10月03日 08:30 消息：重大进展公布。",
        },
      ],
    },
    content: [],
  });

  const result = await runSearch(
    { query: "news", provider: "tavily" },
    { env: {}, now: 1000, clientFactory: h.clientFactory },
  );

  assert.equal(result.hits.length, 2);
  assert.equal(result.hits[0].time.published, Date.UTC(2026, 9, 2));
  assert.equal(result.hits[1].time.published, Date.UTC(2026, 9, 3));
});

test("dynamic context window captures query keywords across paragraphs without 2-sentence cutoff", async () => {
  const paragraph1 = "Introduction sentence one. Introduction sentence two.";
  const paragraph2 = "Background filler sentence three. Background filler sentence four.";
  const paragraph3 = "Crucial finding: the system achieved 99.8% precision with latency under 12ms. This milestone confirmed the architecture validity.";
  const fullContent = `${paragraph1} ${paragraph2} ${paragraph3}`;

  const h = harness({
    structuredContent: {
      results: [{ url: "https://example.com/report", content: fullContent }],
    },
    content: [],
  });

  const result = await runSearch(
    { query: "latency milestone precision", provider: "tavily" },
    { env: {}, now: 1000, clientFactory: h.clientFactory },
  );

  assert.equal(result.hits.length, 1);
  const content = result.hits[0].content;
  assert.ok(content.includes("99.8% precision"));
  assert.ok(content.includes("latency under 12ms"));
});

test("UGC path filtering prunes low-SNR forum URLs in web mode and retains them in all mode", async () => {
  const ugcPayload = {
    structuredContent: {
      results: [
        { url: "https://example.com/official/docs/architecture", title: "Official Docs" },
        { url: "https://example.com/community/threads/12345", title: "Forum Post" },
      ],
    },
    content: [],
  };

  const filtered = await runSearch(
    { query: "docs", provider: "tavily", sourceType: "web" },
    { env: {}, now: 1000, clientFactory: harness(ugcPayload).clientFactory },
  );
  assert.equal(filtered.hits.length, 1);
  assert.equal(filtered.hits[0].url, "https://example.com/official/docs/architecture");

  const unfiltered = await runSearch(
    { query: "docs", provider: "tavily", sourceType: "all" },
    { env: {}, now: 1000, clientFactory: harness(ugcPayload).clientFactory },
  );
  assert.equal(unfiltered.hits.length, 2);
});

test("zero-score keyword search accumulates full sentence context instead of collapsing to single sentence", async () => {
  const s1 = "This is the introductory background sentence.";
  const s2 = "Here is the second sentence providing more context.";
  const s3 = "The third sentence details the system findings.";
  const fullContent = `${s1} ${s2} ${s3}`;

  const h = harness({
    structuredContent: {
      results: [{ url: "https://example.com/report", content: fullContent }],
    },
    content: [],
  });

  const result = await runSearch(
    { query: "unmatched-search-query-xyz", provider: "tavily" },
    { env: {}, now: 1000, clientFactory: h.clientFactory },
  );

  assert.equal(result.hits.length, 1);
  const content = result.hits[0].content;
  assert.ok(content.includes(s1));
  assert.ok(content.includes(s2));
  assert.ok(content.includes(s3));
});

test("CJK text splitting, CJK keywords, and 2-letter acronyms are preserved in context extraction", async () => {
  const cjkContent = "这是关于AI技术的第一句介绍。这是关于非农数据的第二句详细分析！这是第三句总结？";
  const h = harness({
    structuredContent: {
      results: [{ url: "https://example.com/cjk-report", content: cjkContent }],
    },
    content: [],
  });

  const result = await runSearch(
    { query: "AI 非农", provider: "tavily" },
    { env: {}, now: 1000, clientFactory: h.clientFactory },
  );

  assert.equal(result.hits.length, 1);
  const content = result.hits[0].content;
  assert.ok(content.includes("非农数据"));
  assert.ok(content.includes("AI技术"));
});

test("date extraction supports .html extensions, British/European date format, and numeric timestamps", async () => {
  const h = harness({
    structuredContent: {
      results: [
        {
          url: "https://example.com/news/2026-10-02.html",
          content: "Content with date in url path ending with .html",
        },
        {
          url: "https://example.com/article",
          content: "Published on 2 October 2026 by Reuters editorial team.",
        },
        {
          url: "https://example.com/api-post",
          publishedDate: 1700000000,
          content: "Content with numeric unix timestamp in publishedDate.",
        },
      ],
    },
    content: [],
  });

  const result = await runSearch(
    { query: "news", provider: "tavily" },
    { env: {}, now: 1000, clientFactory: h.clientFactory },
  );

  assert.equal(result.hits.length, 3);
  assert.equal(result.hits[0].time.published, Date.UTC(2026, 9, 2));
  assert.equal(result.hits[1].time.published, Date.parse("October 2, 2026"));
  assert.equal(result.hits[2].time.published, 1700000000 * 1000);
});

test("UGC filtering retains editorial /topic/ paths and blocks forum subdomains", async () => {
  const payload = {
    structuredContent: {
      results: [
        { url: "https://example.com/topic/artificial-intelligence", title: "Editorial Topic" },
        { url: "https://community.openai.com/t/12345", title: "Subdomain Forum" },
      ],
    },
    content: [],
  };

  const filtered = await runSearch(
    { query: "ai", provider: "tavily", sourceType: "web" },
    { env: {}, now: 1000, clientFactory: harness(payload).clientFactory },
  );
  assert.equal(filtered.hits.length, 1);
  assert.equal(filtered.hits[0].url, "https://example.com/topic/artificial-intelligence");
});

test("sanitizeQuery strips conversational/polite prefixes in Chinese and English", () => {
  assert.equal(sanitizeQuery("帮我查一下美国9月非农数据"), "美国9月非农数据");
  assert.equal(sanitizeQuery("请问：Node.js StreamableHTTPClientTransport connection reset"), "Node.js StreamableHTTPClientTransport connection reset");
  assert.equal(sanitizeQuery("please search for latest AI model architecture"), "latest AI model architecture");
  assert.equal(sanitizeQuery("find me deepseek v3 paper"), "deepseek v3 paper");
  assert.equal(sanitizeQuery("direct keyword query"), "direct keyword query");
});

test("domains and excludeDomains inject query site syntax and apply client-side post-filtering", async () => {
  let capturedQuery = "";
  const payload = {
    structuredContent: {
      results: [
        { url: "https://bls.gov/news.release/empsit.nr0.htm", title: "BLS Report" },
        { url: "https://reuters.com/business/jobs", title: "Reuters Jobs" },
        { url: "https://random-blog.com/post", title: "Random Blog" },
        { url: "https://blocked-forum.org/discussion", title: "Blocked Forum" },
      ],
    },
    content: [],
  };

  const result = await runSearch(
    {
      query: "jobs report",
      provider: "tavily",
      domains: ["bls.gov", "reuters.com"],
      excludeDomains: ["blocked-forum.org"],
    },
    {
      env: {},
      now: 1000,
      clientFactory: (endpoint, headers, options) => {
        return {
          client: {
            async connect() {},
            async callTool({ arguments: args }) {
              capturedQuery = args.query;
              return payload;
            },
            async close() {},
          },
          transport: { async terminateSession() {}, async close() {} },
        };
      },
    },
  );

  // Verify query site: syntax injection
  assert.ok(capturedQuery.includes("site:bls.gov"));
  assert.ok(capturedQuery.includes("site:reuters.com"));
  assert.ok(capturedQuery.includes("-site:blocked-forum.org"));

  // Verify client post-filtering strictly kept allowed domains
  assert.equal(result.hits.length, 2);
  assert.equal(result.hits[0].url, "https://bls.gov/news.release/empsit.nr0.htm");
  assert.equal(result.hits[1].url, "https://reuters.com/business/jobs");
});

test("authoritative source-type filters non-authoritative domains while strictly preserving original discovery order", async () => {
  const payload = {
    structuredContent: {
      results: [
        { url: "https://reuters.com/article1", title: "First: Reuters" },
        { url: "https://commercial-seo-blog.com/post", title: "Second: Commercial Blog" },
        { url: "https://bls.gov/release", title: "Third: Official BLS" },
        { url: "https://marketing-affiliate.net/review", title: "Fourth: Affiliate" },
        { url: "https://arxiv.org/abs/2401.00001", title: "Fifth: Academic Arxiv" },
      ],
    },
    content: [],
  };

  const result = await runSearch(
    { query: "macro research", provider: "tavily", sourceType: "authoritative" },
    { env: {}, now: 1000, clientFactory: harness(payload).clientFactory },
  );

  // Commercial blog and affiliate are filtered out
  assert.equal(result.hits.length, 3);
  // Crucial: Exact discovery order is preserved (Reuters -> BLS -> Arxiv), zero client-side re-ranking usurpation!
  assert.equal(result.hits[0].url, "https://reuters.com/article1");
  assert.equal(result.hits[1].url, "https://bls.gov/release");
  assert.equal(result.hits[2].url, "https://arxiv.org/abs/2401.00001");
});

test("built CLI executes main when invoked via symlink without silent exit", () => {
  const bundle = new URL("./websearch-codemode.mjs", import.meta.url).pathname;
  const tempDir = getTestTempDir("symlink-test-");
  const symlinkPath = join(tempDir, "websearch-symlink.mjs");
  try {
    symlinkSync(bundle, symlinkPath);
    const res = spawnSync(process.execPath, [symlinkPath, "--help"], { encoding: "utf8" });
    assert.equal(res.status, 1);
    assert.ok(res.stderr.includes("query must be at least 2 chars"));
  } finally {
    try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
});


