#!/usr/bin/env node

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runSearch } from "./websearch-codemode.ts";

function sessionFixturePath(): string {
  return fileURLToPath(new URL(`.test-session-${randomUUID()}.json`, import.meta.url));
}

test("keyed Parallel search uses the documented x-api-key header", async () => {
  let requestHeaders = new Headers();

  const result = await runSearch(
    { query: "parallel auth", provider: "parallel", numResults: 1 },
    {
      env: { PARALLEL_API_KEY: "parallel-test-key" },
      now: 1_000,
      fetchFn: async (_url, init) => {
        requestHeaders = new Headers(init?.headers);
        return Response.json({
          results: [
            {
              url: "https://example.com/parallel",
              title: "Parallel result",
              excerpts: ["A grounded excerpt."],
            },
          ],
        });
      },
    }
  );

  assert.equal(requestHeaders.get("x-api-key"), "parallel-test-key");
  assert.equal(requestHeaders.get("authorization"), null);
  assert.equal(result.hits[0]?.url, "https://example.com/parallel");
});

test("an MCP tool error fails over to the next provider", async () => {
  const result = await runSearch(
    { query: "mcp failover", provider: "exa", numResults: 1 },
    {
      env: {},
      now: 1_000,
      fetchFn: async (url) => {
        if (String(url).includes("mcp.exa.ai")) {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: {
              isError: true,
              content: [{ type: "text", text: "rate limit exceeded" }],
            },
          });
        }
        if (String(url).includes("firecrawl")) {
          return Response.json({
            success: true,
            data: {
              web: [
                {
                  url: "https://example.com/firecrawl",
                  title: "Firecrawl result",
                  description: "A grounded fallback excerpt.",
                },
              ],
            },
          });
        }
        throw new Error(`unexpected provider URL: ${String(url)}`);
      },
    }
  );

  assert.equal(result.hits[0]?.url, "https://example.com/firecrawl");
  assert.ok(result.attempts.some((line) => line.includes("mcp-tool-error")));
  assert.ok(!result.attempts.some((line) => line.includes("exa anon-mcp -> ok 0")));
});

test("an unparseable Exa MCP result fails over instead of succeeding with zero hits", async () => {
  const result = await runSearch(
    { query: "unparseable mcp result", provider: "exa", numResults: 1 },
    {
      env: {},
      now: 1_000,
      fetchFn: async (url) => {
        if (String(url).includes("mcp.exa.ai")) {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [{ type: "text", text: "Search completed without parseable result blocks." }],
            },
          });
        }
        if (String(url).includes("firecrawl")) {
          return Response.json({
            success: true,
            data: {
              web: [
                {
                  url: "https://example.com/unparseable-fallback",
                  title: "Fallback result",
                  description: "A parseable provider supplied the result.",
                },
              ],
            },
          });
        }
        throw new Error(`unexpected provider URL: ${String(url)}`);
      },
    }
  );

  assert.equal(result.hits[0]?.url, "https://example.com/unparseable-fallback");
  assert.ok(result.attempts.some((line) => line.includes("bad-mcp-result")));
  assert.ok(!result.attempts.some((line) => line.includes("exa anon-mcp -> ok 0")));
});

test("a cooling pinned provider fails over instead of aborting", async () => {
  const sessionPath = sessionFixturePath();
  writeFileSync(
    sessionPath,
    JSON.stringify({
      sticky: null,
      cooldowns: { exa: new Date(61_000).toISOString() },
    })
  );

  try {
    const result = await runSearch(
      { query: "pinned cooldown", provider: "exa", numResults: 1, sessionPath },
      {
        env: {},
        now: 1_000,
        fetchFn: async (url) => {
          assert.ok(String(url).includes("firecrawl"));
          return Response.json({
            success: true,
            data: {
              web: [
                {
                  url: "https://example.com/after-cooldown",
                  title: "Fallback result",
                  description: "The next provider remains available.",
                },
              ],
            },
          });
        },
      }
    );

    assert.equal(result.hits[0]?.url, "https://example.com/after-cooldown");
    assert.ok(result.attempts.some((line) => line.includes("exa -> skipped cooling")));
    assert.ok(!result.attempts.some((line) => line.includes("all cooling")));
  } finally {
    unlinkSync(sessionPath);
  }
});

test("search results reject unsafe URLs and escape Markdown source labels", async () => {
  const result = await runSearch(
    { query: "safe sources", provider: "parallel", numResults: 2 },
    {
      env: { PARALLEL_API_KEY: "parallel-test-key" },
      now: 1_000,
      fetchFn: async () =>
        Response.json({
          results: [
            {
              url: "javascript:alert(1)",
              title: "Unsafe result",
              excerpts: ["This result must be discarded."],
            },
            {
              url: "https://example.com/safe",
              title: "<b>Result [safe]</b> *emphasis* `code`_under_|pipe|~strike~",
              excerpts: ["This provider excerpt is untrusted input."],
            },
          ],
        }),
    }
  );

  assert.deepEqual(result.hits.map((hit) => hit.url), ["https://example.com/safe"]);
  assert.deepEqual(result.sources, [
    "[&lt;b&gt;Result \\[safe\\]&lt;/b&gt; \\*emphasis\\* \\`code\\`\\_under\\_\\|pipe\\|\\~strike\\~](https://example.com/safe)",
  ]);
});

test("a pinned search reports all cooling only when every provider is cooling", async () => {
  const sessionPath = sessionFixturePath();
  const until = new Date(61_000).toISOString();
  writeFileSync(
    sessionPath,
    JSON.stringify({
      sticky: null,
      cooldowns: {
        exa: until,
        firecrawl: until,
        parallel: until,
        tavily: until,
      },
    })
  );

  try {
    const result = await runSearch(
      { query: "all cooling", provider: "exa", sessionPath },
      {
        env: {},
        now: 1_000,
        fetchFn: async () => {
          throw new Error("a cooling provider must not be called");
        },
      }
    );

    assert.equal(result.hits.length, 0);
    assert.ok(result.attempts.includes(`all cooling until ${until}`));
  } finally {
    unlinkSync(sessionPath);
  }
});

test("a 5xx response retries the same provider once", async () => {
  let calls = 0;
  const result = await runSearch(
    { query: "retry once", provider: "exa", numResults: 1 },
    {
      env: { EXA_API_KEY: "exa-test-key" },
      now: 1_000,
      fetchFn: async () => {
        calls++;
        if (calls === 1) return new Response("", { status: 503 });
        return Response.json({
          results: [
            {
              url: "https://example.com/retried",
              title: "Retried result",
              text: "The second attempt succeeded.",
            },
          ],
        });
      },
    }
  );

  assert.equal(calls, 2);
  assert.equal(result.hits[0]?.url, "https://example.com/retried");
  assert.ok(result.attempts.includes("search: [retry once] via exa -> error 503 attempt 1"));
});

test("a 429 response cools the provider and fails over without retrying it", async () => {
  let exaCalls = 0;
  const result = await runSearch(
    { query: "rate limit", provider: "exa", numResults: 1 },
    {
      env: { EXA_API_KEY: "exa-test-key" },
      now: 1_000,
      fetchFn: async (url) => {
        if (String(url).includes("api.exa.ai")) {
          exaCalls++;
          return new Response("", { status: 429, headers: { "retry-after": "60" } });
        }
        if (String(url).includes("firecrawl")) {
          return Response.json({
            success: true,
            data: {
              web: [
                {
                  url: "https://example.com/rate-limit-fallback",
                  title: "Rate-limit fallback",
                  description: "Another provider supplied the result.",
                },
              ],
            },
          });
        }
        throw new Error(`unexpected provider URL: ${String(url)}`);
      },
    }
  );

  assert.equal(exaCalls, 1);
  assert.equal(result.hits[0]?.url, "https://example.com/rate-limit-fallback");
  assert.equal(result.cooldowns.exa, new Date(61_000).toISOString());
});

test("duplicate URLs keep the first non-empty title and join distinct excerpts", async () => {
  const result = await runSearch(
    { query: "deduplicate", provider: "parallel", numResults: 2 },
    {
      env: { PARALLEL_API_KEY: "parallel-test-key" },
      now: 1_000,
      fetchFn: async () =>
        Response.json({
          results: [
            {
              url: "https://example.com/duplicate",
              excerpts: ["First excerpt."],
            },
            {
              url: "https://example.com/duplicate",
              title: "Resolved title",
              excerpts: ["Second excerpt."],
            },
          ],
        }),
    }
  );

  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0]?.title, "Resolved title");
  assert.equal(result.hits[0]?.content, "First excerpt. Second excerpt.");
});

test("Exa MCP results pass through the same URL safety boundary", async () => {
  const result = await runSearch(
    { query: "exa safe sources", provider: "exa", numResults: 2 },
    {
      env: {},
      now: 1_000,
      fetchFn: async () =>
        Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [
              {
                type: "text",
                text: [
                  "Title: Unsafe Exa result",
                  "URL: javascript:alert(1)",
                  "Text: Unsafe excerpt.",
                  "",
                  "---",
                  "",
                  "Title: Safe Exa result",
                  "URL: https://example.com/exa-safe",
                  "Text: Safe excerpt.",
                ].join("\n"),
              },
            ],
          },
        }),
    }
  );

  assert.deepEqual(result.hits.map((hit) => hit.url), ["https://example.com/exa-safe"]);
});
