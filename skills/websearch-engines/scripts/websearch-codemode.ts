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

function hasCredential(p: ProviderId, env: Env): boolean {
  if (p === "firecrawl") return true; // anonymous allowed, tighter limits
  if (p === "exa") return Boolean(env["EXA_API_KEY"]);
  if (p === "parallel") return Boolean(env["PARALLEL_API_KEY"]);
  if (p === "tavily") return Boolean(env["TAVILY_API_KEY"]);
  return false;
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

function earliestRetry(s: SessionState): string | null {
  const times = Object.values(s.cooldowns)
    .map((v) => Date.parse(v))
    .filter((t) => !Number.isNaN(t));
  if (times.length === 0) return null;
  return new Date(Math.min(...times)).toISOString();
}

function pickProvider(
  requested: string,
  s: SessionState,
  env: Env,
  now: number
): { first: ProviderId | null; rationale: string } {
  const cred = PROVIDER_ORDER.filter((p) => hasCredential(p, env));
  const avail = cred.filter((p) => !isCooling(p, s, now));
  if (
    (requested === "exa" ||
      requested === "firecrawl" ||
      requested === "parallel" ||
      requested === "tavily") &&
    avail.includes(requested as ProviderId)
  ) {
    return { first: requested as ProviderId, rationale: `pick: pinned ${requested}` };
  }
  if (requested !== "auto" && requested !== "" && requested !== undefined) {
    return {
      first: null,
      rationale: `pick: pinned ${requested} unavailable (no credential or cooling)`,
    };
  }
  if (s.sticky !== null && avail.includes(s.sticky)) {
    return { first: s.sticky, rationale: `pick: sticky ${s.sticky}` };
  }
  if (avail.length === 0) {
    return { first: null, rationale: `pick: none available (${cred.length} credentialed, all cooling)` };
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
  if (words.length <= 6) return [query, query, query].slice(0, 2);
  const mid = Math.ceil(words.length / 2);
  return [
    words.slice(0, 6).join(" "),
    words.slice(mid, mid + 6).join(" ") || query,
  ];
}

function buildRequest(
  p: ProviderId,
  query: string,
  numResults: number,
  type: SearchType,
  env: Env
): { url: string; init: RequestInit } {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (p === "exa") {
    headers["Authorization"] = `Bearer ${env["EXA_API_KEY"] ?? ""}`;
    return {
      url: ENDPOINTS[p],
      init: {
        method: "POST",
        headers,
        body: JSON.stringify({
          query,
          numResults: Math.min(Math.max(numResults, 1), 100),
          type: exaType(type),
        }),
      },
    };
  }
  if (p === "firecrawl") {
    const key = env["FIRECRAWL_API_KEY"];
    if (key) headers["Authorization"] = `Bearer ${key}`;
    const body: Record<string, unknown> = {
      query,
      limit: Math.min(Math.max(numResults, 1), 20),
    };
    if (type === "deep") body["scrape_options"] = { formats: ["markdown"] };
    return { url: ENDPOINTS[p], init: { method: "POST", headers, body: JSON.stringify(body) } };
  }
  if (p === "parallel") {
    headers["Authorization"] = `Bearer ${env["PARALLEL_API_KEY"] ?? ""}`;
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
    };
  }
  headers["Authorization"] = `Bearer ${env["TAVILY_API_KEY"] ?? ""}`;
  return {
    url: ENDPOINTS[p],
    init: {
      method: "POST",
      headers,
      body: JSON.stringify({
        query,
        max_results: Math.min(Math.max(numResults, 1), 20),
        search_depth: tavilyDepth(type),
        include_answer: false,
      }),
    },
  };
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
          content:
            typeof r["excerpt"] === "string"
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
        const firstChunk = rawContent.split("[...]")[0].trim() || rawContent;
        out.push({
          url,
          title: typeof r["title"] === "string" ? (r["title"] as string) : undefined,
          content: firstChunk ? trimSentences(firstChunk) : undefined,
          time: { published: toPublished(r["published_date"]) },
        });
      }
    }
  } catch {
    return out;
  }
  return out.slice(0, numResults);
}

function dedup(hits: Result[]): Result[] {
  const seen = new Set<string>();
  const out: Result[] = [];
  for (const h of hits) {
    if (seen.has(h.url)) continue;
    seen.add(h.url);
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

function cooldownSeconds(res: Response): number {
  const raw = res.headers.get("retry-after");
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0 && n <= 3600) return Math.ceil(n);
    const d = Date.parse(raw);
    if (!Number.isNaN(d)) return Math.max(1, Math.ceil((d - Date.now()) / 1000));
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
  const numResults = Math.min(Math.max(opts.numResults ?? 8, 1), 20);
  const type: SearchType = opts.type === "fast" || opts.type === "deep" ? opts.type : "auto";
  const env = deps?.env ?? process.env;
  const now = deps?.now ?? Date.now();
  const fetchFn = deps?.fetchFn ?? fetch;

  const session = readSession(opts.sessionPath);
  const attempts: string[] = [];
  const { first, rationale } = pickProvider(provider, session, env, now);
  attempts.push(`select: ${rationale}`);

  if (first === null) {
    const earliest = earliestRetry(session);
    if (earliest) attempts.push(`all cooling until ${earliest}`);
    writeSession(opts.sessionPath, session);
    return { pick: rationale, attempts, hits: [], sources: [], cooldowns: session.cooldowns };
  }

  for (const p of orderFrom(first)) {
    if (isCooling(p, session, Date.now())) {
      attempts.push(`search: [${query}] via ${p} -> skipped cooling`);
      continue;
    }
    if (!hasCredential(p, env) && p !== "firecrawl") {
      attempts.push(`search: [${query}] via ${p} -> skipped no env credential (caller may try host integration)`);
      continue;
    }
    let retried = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { url, init } = buildRequest(p, query, numResults, type, env);
        const res = await fetchWithTimeout(url, init, fetchFn);
        if (res.status === 429) {
          const secs = cooldownSeconds(res);
          const until = new Date(Date.now() + secs * 1000).toISOString();
          session.cooldowns[p] = until;
          attempts.push(`search: [${query}] via ${p} -> 429 cooldown ${secs}s`);
          break; // fail over, no same-provider retry on 429
        }
        if (res.status >= 500) {
          attempts.push(`search: [${query}] via ${p} -> error ${res.status} attempt ${attempt}`);
          if (!retried) {
            retried = true;
            continue; // one same-provider retry
          }
          break;
        }
        if (res.status === 401 || res.status === 403 || res.status === 400) {
          attempts.push(`search: [${query}] via ${p} -> error ${res.status} no retry`);
          break;
        }
        if (!res.ok) {
          attempts.push(`search: [${query}] via ${p} -> error ${res.status} no retry`);
          break;
        }
        const payload = (await res.json()) as unknown;
        const hits = dedup(normalize(p, payload, numResults));
        attempts.push(`search: [${query}] via ${p} -> ok ${hits.length}`);
        session.sticky = p;
        writeSession(opts.sessionPath, session);
        return {
          pick: rationale,
          attempts,
          hits,
          sources: hits.map((h) => `[${h.title ?? h.url}](${h.url})`),
          cooldowns: session.cooldowns,
        };
      } catch (err) {
        const isTimeout =
          err !== null &&
          typeof err === "object" &&
          "name" in err &&
          (err as { name?: string }).name === "AbortError";
        attempts.push(
          `search: [${query}] via ${p} -> ${isTimeout ? "timeout" : "error"} attempt ${attempt}`
        );
        if (!retried) {
          retried = true;
          continue; // one same-provider retry for timeout/network
        }
        break;
      }
    }
  }

  writeSession(opts.sessionPath, session);
  return { pick: rationale, attempts, hits: [], sources: [], cooldowns: session.cooldowns };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);
  const query = args["query"] ?? args["q"] ?? "";
  try {
    const out = await runSearch({
      query,
      provider: args["provider"] ?? "auto",
      numResults: args["numResults"] !== undefined ? Number(args["numResults"]) : 8,
      type: (args["type"] as SearchType) ?? "auto",
      sessionPath: args["session"],
    });
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  } catch (err) {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}

const isMain = process.argv[1]?.endsWith("websearch-codemode.ts") ?? false;
if (isMain) {
  void main();
}
