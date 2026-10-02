#!/usr/bin/env node
/**
 * websearch-codemode.ts — Code Mode single-file bundle for websearch-engines.
 * Zero dependencies. REST-in-code: no MCP Tool Definitions loaded into context.
 * The subagent runs this once per search; raw payloads never leave this process.
 *
 * Usage:
 *   node --experimental-strip-types scripts/websearch-codemode.ts \
 *     --query "bun latest release 2026" --provider auto --numResults 8 \
 *     --type auto --session ./session.json
 *
 * Requires Node.js >= 22 (--experimental-strip-types).
 * Output (stdout, JSON only):
 *   { pick, attempts: string[], hits: Result[], sources: string[], cooldowns: Record<string,string> }
 */

// @ts-ignore - node builtins available at runtime, no @types/node needed
import fs from "node:fs";

declare const process: {
  env: Record<string, string | undefined>;
  argv: string[];
  stdout: { write(s: string): void };
  stderr: { write(s: string): void };
  exit(code: number): void;
};

type Env = Record<string, string | undefined>;

export type SearchType = "auto" | "fast" | "deep";
export type ProviderId = "exa" | "firecrawl" | "parallel" | "tavily";

export interface Result {
  url: string;
  title?: string;
  content?: string;
  time: { published?: number };
}

interface SessionState {
  sticky: ProviderId | null;
  cooldowns: Record<string, string>; // provider -> ISO8601 deadline
}

const PROVIDER_ORDER: ProviderId[] = ["exa", "firecrawl", "parallel", "tavily"];
const ATTEMPT_TIMEOUT_MS = 25_000;
const DEFAULT_COOLDOWN_S = 60;

const ENDPOINTS: Record<ProviderId, string> = {
  exa: "https://api.exa.ai/search",
  firecrawl: "https://api.firecrawl.dev/v2/search",
  parallel: "https://api.parallel.ai/v1/search",
  tavily: "https://api.tavily.com/search",
};

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else {
      out[key] = "true";
    }
  }
  return out;
}

function envKey(p: ProviderId, env: Env): string | undefined {
  if (p === "exa") return env["EXA_API_KEY"];
  if (p === "parallel") return env["PARALLEL_API_KEY"];
  if (p === "firecrawl") return env["FIRECRAWL_API_KEY"];
  if (p === "tavily") return env["TAVILY_API_KEY"];
  return undefined;
}

// Every engine has a verified anonymous transport (probed live 2026-10-01):
// exa + parallel via keyless hosted MCP, firecrawl via anonymous REST,
// tavily via REST + X-Tavily-Access-Mode: keyless header.
const MCP_ENDPOINTS: Record<string, string> = {
  exa: "https://mcp.exa.ai/mcp",
  parallel: "https://search.parallel.ai/mcp",
};

function useAnonymous(p: ProviderId, env: Env): boolean {
  return !envKey(p, env);
}

function readSession(path: string | undefined): SessionState {
  const base: SessionState = { sticky: null, cooldowns: {} };
  if (!path) return base;
  try {
    const raw = fs.readFileSync(path, "utf8");
    const parsed = JSON.parse(raw) as Partial<SessionState>;
    return {
      sticky:
        parsed.sticky === "exa" ||
        parsed.sticky === "firecrawl" ||
        parsed.sticky === "parallel" ||
        parsed.sticky === "tavily"
          ? parsed.sticky
          : null,
      cooldowns:
        parsed.cooldowns !== null && typeof parsed.cooldowns === "object"
          ? (parsed.cooldowns as Record<string, string>)
          : {},
    };
  } catch {
    return base;
  }
}

function writeSession(path: string | undefined, s: SessionState): void {
  if (!path) return;
  try {
    fs.writeFileSync(path, JSON.stringify(s, null, 2), "utf8");
  } catch {
    // best-effort only; session is advisory
  }
}

function isCooling(p: ProviderId, s: SessionState, now: number): boolean {
  const until = s.cooldowns[p];
  if (!until) return false;
  const t = Date.parse(until);
  if (Number.isNaN(t)) return false;
  return t > now;
}

function earliestRetry(s: SessionState, now: number): string | null {
  const times = Object.values(s.cooldowns)
    .map((v) => Date.parse(v))
    .filter((t) => !Number.isNaN(t) && t > now);
  if (times.length === 0) return null;
  return new Date(Math.min(...times)).toISOString();
}

function pickProvider(
  requested: string,
  s: SessionState,
  _env: Env,
  now: number
): { first: ProviderId | null; rationale: string } {
  // All four engines are always usable: keyed REST when a key is configured,
  // verified anonymous transports otherwise. Only cooldowns take providers
  // out of the pool.
  const avail = PROVIDER_ORDER.filter((p) => !isCooling(p, s, now));
  if (
    requested === "exa" ||
    requested === "firecrawl" ||
    requested === "parallel" ||
    requested === "tavily"
  ) {
    return {
      first: requested,
      rationale: avail.includes(requested)
        ? `pick: pinned ${requested}`
        : `pick: pinned ${requested} (cooling; failover enabled)`,
    };
  }
  if (requested !== "auto" && requested !== "" && requested !== undefined) {
    return {
      first: null,
      rationale: `pick: pinned ${requested} unavailable (cooling)`,
    };
  }
  if (s.sticky !== null && avail.includes(s.sticky)) {
    return { first: s.sticky, rationale: `pick: sticky ${s.sticky}` };
  }
  if (avail.length === 0) {
    return { first: null, rationale: `pick: none available (all cooling)` };
  }
  const idx = Math.floor(Math.random() * avail.length);
  return { first: avail[idx], rationale: `pick: random ${avail[idx]} (${idx + 1} of ${avail.length})` };
}

function orderFrom(first: ProviderId): ProviderId[] {
  return [first, ...PROVIDER_ORDER.filter((p) => p !== first)];
}

function exaType(t: SearchType): string {
  if (t === "fast") return "fast";
  if (t === "deep") return "deep";
  return "auto";
}

function parallelMode(t: SearchType): string {
  if (t === "fast") return "basic";
  return "advanced";
}

function tavilyDepth(t: SearchType): string {
  if (t === "fast") return "fast";
  if (t === "deep") return "advanced";
  return "basic";
}

function keywordQueries(query: string): string[] {
  const words = query.split(/\s+/).filter(Boolean).slice(0, 12);
  if (words.length <= 6) return [query];
  const mid = Math.ceil(words.length / 2);
  const second = words.slice(mid, mid + 6).join(" ");
  return second && second !== query ? [query, second] : [query];
}

type CallKind = "rest" | "mcp";

interface BuiltCall {
  url: string;
  init: RequestInit;
  kind: CallKind;
  anon: boolean;
}

function mcpBody(tool: string, args: Record<string, unknown>): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: tool, arguments: args },
  });
}

const MCP_ACCEPT = "application/json, text/event-stream";

function buildCall(
  p: ProviderId,
  query: string,
  numResults: number,
  type: SearchType,
  env: Env
): BuiltCall {
  const key = envKey(p, env);
  const n = Math.min(Math.max(numResults, 1), 100);
  if (!key) {
    // Anonymous transports, all verified live 2026-10-01.
    if (p === "exa") {
      return {
        url: MCP_ENDPOINTS["exa"],
        init: {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: MCP_ACCEPT },
          body: mcpBody("web_search_exa", { query, numResults: Math.min(n, 100) }),
        },
        kind: "mcp",
        anon: true,
      };
    }
    if (p === "parallel") {
      return {
        url: MCP_ENDPOINTS["parallel"],
        init: {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: MCP_ACCEPT,
            "User-Agent": "websearch-codemode/1",
          },
          body: mcpBody("web_search", {
            objective: query.slice(0, 500),
            search_queries: keywordQueries(query).slice(0, 3),
          }),
        },
        kind: "mcp",
        anon: true,
      };
    }
    if (p === "tavily") {
      return {
        url: ENDPOINTS[p],
        init: {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Tavily-Access-Mode": "keyless",
          },
          body: JSON.stringify({
            query,
            max_results: Math.min(n, 20),
            search_depth: tavilyDepth(type),
            include_answer: false,
          }),
        },
        kind: "rest",
        anon: true,
      };
    }
    // firecrawl: anonymous REST, no header needed.
    return {
      url: ENDPOINTS[p],
      init: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, limit: Math.min(n, 20) }),
      },
      kind: "rest",
      anon: true,
    };
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (p === "parallel") headers["x-api-key"] = key;
  else headers["Authorization"] = `Bearer ${key}`;
  if (p === "exa") {
    return {
      url: ENDPOINTS[p],
      init: {
        method: "POST",
        headers,
        body: JSON.stringify({
          query,
          numResults: Math.min(Math.max(numResults, 1), 100),
          type: exaType(type),
          contents: { text: true },
        }),
      },
      kind: "rest",
      anon: false,
    };
  }
  if (p === "firecrawl") {
    const body: Record<string, unknown> = {
      query,
      limit: Math.min(Math.max(numResults, 1), 20),
    };
    if (type === "deep") body["scrape_options"] = { formats: ["markdown"] };
    return {
      url: ENDPOINTS[p],
      init: { method: "POST", headers, body: JSON.stringify(body) },
      kind: "rest",
      anon: false,
    };
  }
  if (p === "parallel") {
    return {
      url: ENDPOINTS[p],
      init: {
        method: "POST",
        headers,
        body: JSON.stringify({
          search_queries: keywordQueries(query).slice(0, 3),
          objective: query.slice(0, 500),
          mode: parallelMode(type),
          advanced_settings: { max_results: Math.min(Math.max(numResults, 1), 20) },
        }),
      },
      kind: "rest",
      anon: false,
    };
  }
  return {
    url: ENDPOINTS[p],
    init: {
      method: "POST",
      headers,
      body: JSON.stringify({
        query,
        max_results: Math.min(Math.max(numResults, 1), 20),
        search_depth: tavilyDepth(type),
        chunks_per_source: 3,
        include_answer: false,
      }),
    },
    kind: "rest",
    anon: false,
  };
}

// Monthly shared keyless budgets can exhaust; treat as a long cooldown, not
// a terminal error. 24h matches the "monthly cap, retry tomorrow" shape.
const TAVILY_CAP_COOLDOWN_S = 24 * 3600;

function isCapExhausted(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const code = (payload as Record<string, unknown>)["code"];
  const message = (payload as Record<string, unknown>)["message"];
  const hay = `${typeof code === "string" ? code : ""} ${typeof message === "string" ? message : ""}`;
  return /cap_reached|cap-exhausted|monthly_cap/i.test(hay);
}

interface McpResponse {
  result?: Record<string, unknown>;
  isError: boolean;
}

// Unwrap an MCP JSON-RPC response body (direct JSON or SSE `data:` frames)
// while preserving protocol and tool-level error state.
function parseMcpResponse(bodyText: string): McpResponse | undefined {
  const tryEnvelope = (s: string): McpResponse | undefined => {
    try {
      const d = JSON.parse(s) as { result?: unknown; error?: unknown };
      const result =
        typeof d.result === "object" && d.result !== null
          ? (d.result as Record<string, unknown>)
          : undefined;
      if (!result && d.error === undefined) return undefined;
      return {
        result,
        isError: d.error !== undefined || result?.["isError"] === true,
      };
    } catch {
      return undefined;
    }
  };
  const trimmed = bodyText.trim();
  if (trimmed.startsWith("{")) {
    const direct = tryEnvelope(trimmed);
    if (direct) return direct;
  }
  for (const line of trimmed.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const r = tryEnvelope(line.slice(6).trim());
    if (r) return r;
  }
  return undefined;
}

function firstTextContent(result: Record<string, unknown> | undefined): string | undefined {
  const content = result?.["content"];
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    if (
      typeof item === "object" &&
      item !== null &&
      typeof (item as Record<string, unknown>)["text"] === "string"
    ) {
      return (item as Record<string, string>)["text"];
    }
  }
  return undefined;
}

// Parse Exa MCP text blocks: `Title:/URL:/Published:` + `Highlights:`/`Text:`
// sections separated by blank `---` lines (mirrors upstream parseResults).
function parseExaBlocks(text: string, numResults: number): Result[] {
  const out: Result[] = [];
  for (const block of text.split(/\n\n---\n\n/)) {
    const url = block.match(/^URL:\s*(.+)$/m)?.[1]?.trim() ?? "";
    if (!url) continue;
    const title = block.match(/^Title:\s*(.+)$/m)?.[1]?.trim();
    const publishedText = block.match(/^Published:\s*(.+)$/m)?.[1]?.trim();
    const body = block.match(/^(?:Highlights|Text):\s*\n?([\s\S]*)$/m)?.[1]?.trim() ?? "";
    out.push({
      url,
      ...(title && title !== "N/A" ? { title } : {}),
      ...(body ? { content: trimSentences(body) } : {}),
      time: { published: toPublished(publishedText && publishedText !== "N/A" ? publishedText : undefined) },
    });
  }
  return out.slice(0, numResults);
}

function trimSentences(s: string, max = 2): string {
  const parts = s.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+/);
  return parts.slice(0, max).join(" ").slice(0, 600);
}

function toPublished(v: unknown): number | undefined {
  if (typeof v !== "string" || v.length === 0) return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
}

function normalize(p: ProviderId, payload: unknown, numResults: number): Result[] {
  const out: Result[] = [];
  try {
    if (p === "exa") {
      const arr = (payload as { results?: Array<Record<string, unknown>> }).results ?? [];
      for (const r of arr) {
        const url = typeof r["url"] === "string" ? (r["url"] as string) : "";
        if (!url) continue;
        out.push({
          url,
          title: typeof r["title"] === "string" ? (r["title"] as string) : undefined,
          content:
            typeof r["text"] === "string"
              ? trimSentences(r["text"] as string)
              : typeof r["summary"] === "string"
                ? trimSentences(r["summary"] as string)
                : undefined,
          time: { published: toPublished(r["publishedDate"] ?? r["published_date"]) },
        });
      }
    } else if (p === "firecrawl") {
      const data = (payload as { data?: { web?: Array<Record<string, unknown>> } }).data;
      const arr = data?.web ?? [];
      for (const r of arr) {
        const url = typeof r["url"] === "string" ? (r["url"] as string) : "";
        if (!url) continue;
        out.push({
          url,
          title: typeof r["title"] === "string" ? (r["title"] as string) : undefined,
          content:
            typeof r["description"] === "string" ? trimSentences(r["description"] as string) : undefined,
          time: {},
        });
      }
    } else if (p === "parallel") {
      const arr = (payload as { results?: Array<Record<string, unknown>> }).results
        ?? (payload as { sources?: Array<Record<string, unknown>> }).sources
        ?? [];
      for (const r of arr) {
        const url = typeof r["url"] === "string" ? (r["url"] as string) : "";
        if (!url) continue;
        out.push({
          url,
          title: typeof r["title"] === "string" ? (r["title"] as string) : undefined,
          content: Array.isArray(r["excerpts"])
            ? trimSentences(
                (r["excerpts"] as unknown[]).filter((e) => typeof e === "string").join(" ")
              )
            : typeof r["excerpt"] === "string"
              ? trimSentences(r["excerpt"] as string)
              : typeof r["content"] === "string"
                ? trimSentences(r["content"] as string)
                : undefined,
          time: { published: toPublished(r["published_date"] ?? r["publishedDate"]) },
        });
      }
    } else {
      const arr = (payload as { results?: Array<Record<string, unknown>> }).results ?? [];
      for (const r of arr) {
        const url = typeof r["url"] === "string" ? (r["url"] as string) : "";
        if (!url) continue;
        const rawContent = typeof r["content"] === "string" ? (r["content"] as string) : "";
        const spans = rawContent
          .split("[...]")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
          .map((s) => trimSentences(s));
        const joined = spans.join(" ");
        out.push({
          url,
          title: typeof r["title"] === "string" ? (r["title"] as string) : undefined,
          content: joined ? joined.slice(0, 1200) : undefined,
          time: { published: toPublished(r["published_date"]) },
        });
      }
    }
  } catch {
    return out;
  }
  return out.slice(0, numResults);
}

function safeHttpUrl(raw: string): string | undefined {
  if (/[\u0000-\u0020\u007f]/.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) {
      return undefined;
    }
    if (url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

function sourceLink(hit: Result): string {
  const rawLabel = (hit.title ?? hit.url)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
  const label = rawLabel
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\\|`|\*|_|\[|\]|\{|\}|\(|\)|#|\+|\.|!|\||~|-/g, "\\$&");
  const destination = hit.url
    .replace(/\\/g, "%5C")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29");
  return `[${label}](${destination})`;
}

function dedup(hits: Result[]): Result[] {
  const byUrl = new Map<string, Result>();
  const out: Result[] = [];
  for (const h of hits) {
    const url = safeHttpUrl(h.url);
    if (!url) continue;
    h.url = url;
    const existing = byUrl.get(url);
    if (existing) {
      if (!existing.title && h.title) existing.title = h.title;
      if (h.content && h.content !== existing.content) {
        existing.content = existing.content
          ? `${existing.content} ${h.content}`.slice(0, 1200)
          : h.content;
      }
      if (existing.time.published === undefined && h.time.published !== undefined) {
        existing.time.published = h.time.published;
      }
      continue;
    }
    byUrl.set(url, h);
    if (!h.title) delete h.title;
    if (!h.content) delete h.content;
    if (h.time.published === undefined) h.time = {};
    out.push(h);
  }
  return out;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ATTEMPT_TIMEOUT_MS);
  try {
    return await fetchFn(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

function cooldownSeconds(res: Response, now: number): number {
  const raw = res.headers.get("retry-after");
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0 && n <= 3600) return Math.ceil(n);
    const d = Date.parse(raw);
    if (!Number.isNaN(d)) return Math.max(1, Math.ceil((d - now) / 1000));
  }
  return DEFAULT_COOLDOWN_S;
}

export async function runSearch(
  opts: {
    query: string;
    provider?: string;
    numResults?: number;
    type?: SearchType;
    sessionPath?: string;
  },
  deps?: { fetchFn?: typeof fetch; env?: Env; now?: number }
): Promise<{
  pick: string;
  attempts: string[];
  hits: Result[];
  sources: string[];
  cooldowns: Record<string, string>;
}> {
  const query = (opts.query ?? "").trim();
  if (query.length < 2) throw new Error("query must be at least 2 chars");
  const provider = opts.provider ?? "auto";
  const requested = Number(opts.numResults ?? 8);
  const numResults = Math.min(Math.max(Number.isFinite(requested) ? requested : 8, 1), 20);
  const type: SearchType = opts.type === "fast" || opts.type === "deep" ? opts.type : "auto";
  const env = deps?.env ?? process.env;
  const now = deps?.now ?? Date.now();
  const fetchFn = deps?.fetchFn ?? fetch;

  const session = readSession(opts.sessionPath);
  const attempts: string[] = [];
  const { first, rationale } = pickProvider(provider, session, env, now);
  attempts.push(`select: ${rationale}`);

  if (first === null) {
    const earliest = earliestRetry(session, now);
    if (earliest) attempts.push(`all cooling until ${earliest}`);
    writeSession(opts.sessionPath, session);
    return { pick: rationale, attempts, hits: [], sources: [], cooldowns: session.cooldowns };
  }

  for (const p of orderFrom(first)) {
    if (isCooling(p, session, now)) {
      attempts.push(`search: [${query}] via ${p} -> skipped cooling`);
      continue;
    }
    const call = buildCall(p, query, numResults, type, env);
    const via = call.anon ? `${p} anon-${call.kind}` : p;
    let retried = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetchWithTimeout(call.url, call.init, fetchFn);
        if (res.status === 429) {
          const secs = cooldownSeconds(res, now);
          const until = new Date(now + secs * 1000).toISOString();
          session.cooldowns[p] = until;
          attempts.push(`search: [${query}] via ${via} -> 429 cooldown ${secs}s`);
          break; // fail over, no same-provider retry on 429
        }
        if (res.status >= 500) {
          attempts.push(`search: [${query}] via ${via} -> error ${res.status} attempt ${attempt}`);
          if (!retried) {
            retried = true;
            continue; // one same-provider retry
          }
          break;
        }
        if (res.status === 401 || res.status === 403 || res.status === 400) {
          attempts.push(`search: [${query}] via ${via} -> error ${res.status} no retry`);
          break;
        }
        if (!res.ok) {
          attempts.push(`search: [${query}] via ${via} -> error ${res.status} no retry`);
          break;
        }
        let hits: Result[];
        if (call.kind === "mcp") {
          const mcp = parseMcpResponse(await res.text());
          if (mcp?.isError) {
            attempts.push(`search: [${query}] via ${via} -> error mcp-tool-error no retry`);
            break;
          }
          const text = mcp?.result ? firstTextContent(mcp.result) : undefined;
          if (p === "exa") {
            hits = text ? dedup(parseExaBlocks(text, numResults)) : [];
          } else if (text) {
            hits = dedup(normalize(p, JSON.parse(text) as unknown, numResults));
          } else {
            attempts.push(`search: [${query}] via ${via} -> error bad-mcp-envelope no retry`);
            break;
          }
          if (hits.length === 0) {
            attempts.push(`search: [${query}] via ${via} -> error bad-mcp-result no retry`);
            break;
          }
        } else {
          const payload = (await res.json()) as unknown;
          if (p === "tavily" && isCapExhausted(payload)) {
            const until = new Date(now + TAVILY_CAP_COOLDOWN_S * 1000).toISOString();
            session.cooldowns[p] = until;
            attempts.push(`search: [${query}] via ${via} -> cap-exhausted, cooldown 24h`);
            break;
          }
          hits = dedup(normalize(p, payload, numResults));
        }
        attempts.push(`search: [${query}] via ${via} -> ok ${hits.length}`);
        session.sticky = p;
        writeSession(opts.sessionPath, session);
        return {
          pick: rationale,
          attempts,
          hits,
          sources: hits.map(sourceLink),
          cooldowns: session.cooldowns,
        };
      } catch (err) {
        const isTimeout =
          err !== null &&
          typeof err === "object" &&
          "name" in err &&
          (err as { name?: string }).name === "AbortError";
        attempts.push(
          `search: [${query}] via ${via} -> ${isTimeout ? "timeout" : "error"} attempt ${attempt}`
        );
        if (!retried) {
          retried = true;
          continue; // one same-provider retry for timeout/network
        }
        break;
      }
    }
  }

  if (PROVIDER_ORDER.every((p) => isCooling(p, session, now))) {
    const earliest = earliestRetry(session, now);
    if (earliest) attempts.push(`all cooling until ${earliest}`);
  }
  writeSession(opts.sessionPath, session);
  return { pick: rationale, attempts, hits: [], sources: [], cooldowns: session.cooldowns };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);
  const query = args["query"] ?? args["q"] ?? "";
  try {
    const rawNum = args["numResults"] !== undefined ? Number(args["numResults"]) : 8;
    const out = await runSearch({
      query,
      provider: args["provider"] ?? "auto",
      numResults: Number.isFinite(rawNum) ? rawNum : 8,
      type: (args["type"] as SearchType) ?? "auto",
      sessionPath: args["session"],
    });
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  } catch (err) {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}

const isMain = process.argv[1]?.split(/[\\/]/).pop() === "websearch-codemode.ts";
if (isMain) {
  void main();
}
