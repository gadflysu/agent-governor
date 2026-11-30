#!/usr/bin/env node
/** Bundled MCP-only Code Mode runtime for websearch-engines. */
import fs from "node:fs";
import { pathToFileURL } from "node:url";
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

type Env = Record<string, string | undefined>;

export type SearchType = "auto" | "fast" | "deep";
export type Freshness = "all" | "year" | "month" | "week" | "day";
export type SourceType = "all" | "web" | "authoritative";
export type ProviderId = "exa" | "firecrawl" | "parallel" | "tavily";

export interface Result {
  url: string;
  title?: string;
  content?: string;
  time: { published?: number };
}

interface SessionState {
  sticky: ProviderId | null;
  cooldowns: Record<string, string>;
}

type MCPClient = Pick<Client, "connect" | "callTool" | "close">;
type Transport = Pick<StreamableHTTPClientTransport, "close" | "terminateSession">;

interface ClientAttempt {
  client: MCPClient;
  transport: Transport;
  retryAfter?: () => string | null;
}

type ClientFactory = (
  endpoint: string,
  headers: Record<string, string>,
  options: { versionNegotiation: { mode: "auto" } },
) => ClientAttempt;

const PROVIDERS: ProviderId[] = ["exa", "firecrawl", "parallel", "tavily"];
const ENDPOINT: Record<ProviderId, string> = {
  exa: "https://mcp.exa.ai/mcp",
  firecrawl: "https://mcp.firecrawl.dev/v2/mcp",
  parallel: "https://search.parallel.ai/mcp",
  tavily: "https://mcp.tavily.com/mcp/",
};
const TOOL: Record<ProviderId, string> = {
  exa: "web_search_exa",
  firecrawl: "firecrawl_search",
  parallel: "web_search",
  tavily: "tavily_search",
};
const ATTEMPT_TIMEOUT_MS = 25_000;
const DEFAULT_COOLDOWN_S = 60;
const TAVILY_CAP_COOLDOWN_S = 86_400;

function defaultClientFactory(
  endpoint: string,
  headers: Record<string, string>,
  options: { versionNegotiation: { mode: "auto" } },
): ClientAttempt {
  const client = new Client({ name: "websearch-engines", version: "0.8.0" }, options);
  let retryAfter: string | null = null;
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers },
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (response.status === 429) retryAfter = response.headers.get("retry-after");
      return response;
    },
  });
  return { client, transport, retryAfter: () => retryAfter };
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const equalsIndex = arg.indexOf("=");
    if (equalsIndex !== -1) {
      out[arg.slice(2, equalsIndex)] = arg.slice(equalsIndex + 1);
      continue;
    }
    const key = arg.slice(2);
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

function envKey(provider: ProviderId, env: Env): string | undefined {
  const names: Record<ProviderId, string> = {
    exa: "EXA_API_KEY",
    firecrawl: "FIRECRAWL_API_KEY",
    parallel: "PARALLEL_API_KEY",
    tavily: "TAVILY_API_KEY",
  };
  return env[names[provider]];
}

function headersFor(provider: ProviderId, env: Env): Record<string, string> {
  const key = envKey(provider, env);
  if (key) {
    return provider === "exa"
      ? { "x-api-key": key }
      : { Authorization: `Bearer ${key}` };
  }
  return provider === "tavily" ? { "X-Tavily-Access-Mode": "keyless" } : {};
}

function readSession(path?: string): SessionState {
  const base: SessionState = { sticky: null, cooldowns: {} };
  if (!path) return base;
  try {
    const parsed = JSON.parse(fs.readFileSync(path, "utf8")) as Partial<SessionState>;
    return {
      sticky: PROVIDERS.includes(parsed.sticky as ProviderId)
        ? (parsed.sticky as ProviderId)
        : null,
      cooldowns:
        parsed.cooldowns && typeof parsed.cooldowns === "object"
          ? parsed.cooldowns
          : {},
    };
  } catch {
    return base;
  }
}

function writeSession(path: string | undefined, state: SessionState): void {
  if (!path) return;
  try {
    fs.writeFileSync(path, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // Session state is advisory.
  }
}

function isCooling(provider: ProviderId, state: SessionState, now: number): boolean {
  const until = Date.parse(state.cooldowns[provider] ?? "");
  return Number.isFinite(until) && until > now;
}

function earliestRetry(state: SessionState, now: number): string | null {
  const times = Object.values(state.cooldowns)
    .map(Date.parse)
    .filter((time) => Number.isFinite(time) && time > now);
  return times.length ? new Date(Math.min(...times)).toISOString() : null;
}

function pickProvider(
  requested: string,
  state: SessionState,
  now: number,
): { first: ProviderId | null; rationale: string } {
  const available = PROVIDERS.filter((provider) => !isCooling(provider, state, now));
  if (PROVIDERS.includes(requested as ProviderId)) {
    const provider = requested as ProviderId;
    const suffix = available.includes(provider) ? "" : " (cooling; failover enabled)";
    return { first: provider, rationale: `pick: pinned ${requested}${suffix}` };
  }
  if (requested !== "auto" && requested !== "") {
    return { first: null, rationale: `pick: pinned ${requested} unavailable (cooling)` };
  }
  if (state.sticky && available.includes(state.sticky)) {
    return { first: state.sticky, rationale: `pick: sticky ${state.sticky}` };
  }
  if (!available.length) {
    return { first: null, rationale: "pick: none available (all cooling)" };
  }
  const index = Math.floor(Math.random() * available.length);
  return {
    first: available[index]!,
    rationale: `pick: random ${available[index]} (${index + 1} of ${available.length})`,
  };
}

function orderFrom(first: ProviderId): ProviderId[] {
  return [first, ...PROVIDERS.filter((provider) => provider !== first)];
}

function keywordQueries(query: string): string[] {
  // Whitespace reduction cannot preserve search operators or quoted phrases.
  if (/[()"]|\b(?:AND|OR|NOT)\b|(?:^|\s)-?[a-zA-Z][\w-]*:/.test(query)) return [query];
  const words = query.split(/\s+/).filter(Boolean).slice(0, 12);
  if (words.length <= 6) return [query];
  const middle = Math.ceil(words.length / 2);
  const second = words.slice(middle, middle + 6).join(" ");
  return second && second !== query ? [query, second] : [query];
}

function cutoffMs(freshness: Freshness | undefined, now: number): number | undefined {
  if (!freshness || freshness === "all") return undefined;
  const durations: Record<Exclude<Freshness, "all">, number> = {
    day: 24 * 3600 * 1000,
    week: 7 * 24 * 3600 * 1000,
    month: 30 * 24 * 3600 * 1000,
    year: 365 * 24 * 3600 * 1000,
  };
  const duration = durations[freshness];
  return duration ? now - duration : undefined;
}

const CONVERSATIONAL_PREFIX_PATTERN =
  /^(?:请问(?:一下)?|请帮我(?:查询?|检索|搜索|查|找)?(?:一下)?|帮我(?:查询?|检索|搜索|查|找)?(?:一下)?|(?:请|麻烦)?(?:查询?|检索|搜索|查|找)(?:一下)?|search\s+for|please\s+search\s+for|can\s+you\s+find|find\s+me|look\s+up)\s*[:：,]?\s*(?:关于\s*)?/i;

export function sanitizeQuery(raw: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  const stripped = trimmed.replace(CONVERSATIONAL_PREFIX_PATTERN, "").trim();
  return stripped.length >= 2 ? stripped : trimmed;
}

export function parseDomains(raw?: string | string[]): string[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : raw.split(",");
  return list
    .map((d) => d.trim().toLowerCase().replace(/^https?:\/\//i, "").replace(/\/.*$/, ""))
    .filter(Boolean);
}

export function buildEffectiveQuery(
  query: string,
  domains?: string[],
  excludeDomains?: string[],
): string {
  let q = sanitizeQuery(query);
  if (domains && domains.length > 0) {
    const siteClauses = domains.map((d) => `site:${d}`).join(" OR ");
    q = domains.length === 1 ? `${q} ${siteClauses}` : `${q} (${siteClauses})`;
  }
  if (excludeDomains && excludeDomains.length > 0) {
    const excludeClauses = excludeDomains.map((d) => `-site:${d}`).join(" ");
    q = `${q} ${excludeClauses}`;
  }
  return q.trim();
}

function toolArgs(
  provider: ProviderId,
  query: string,
  numResults: number,
  type: SearchType,
  freshness?: Freshness,
  now = Date.now(),
): Record<string, unknown> {
  if (provider === "exa") {
    const base: Record<string, unknown> = { query, objective: query.slice(0, 4096), numResults };
    const cutoff = cutoffMs(freshness, now);
    if (cutoff !== undefined) {
      base.startPublishedDate = new Date(cutoff).toISOString();
    }
    return base;
  }
  if (provider === "firecrawl") {
    return {
      query,
      limit: numResults,
      sources: ["web"],
      domainTools: false,
      highlights: true,
    };
  }
  if (provider === "parallel") {
    const queries = keywordQueries(query).slice(0, 3).filter(Boolean);
    return { objective: query, search_queries: queries.length ? queries : [query] };
  }
  const base: Record<string, unknown> = {
    query,
    max_results: numResults,
    search_depth: type === "fast" ? "fast" : type === "deep" ? "advanced" : "basic",
  };
  if (freshness && freshness !== "all") {
    base.time_range = freshness;
  }
  return base;
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "what", "when", "where", "which", "who", "will", "how", "has", "have", "had",
  "about", "into", "more", "some", "such", "than", "them", "then", "there",
  "in", "to", "at", "by", "on", "of", "is", "it", "or", "as", "an", "be", "do", "no", "so", "up",
]);

function extractKeywords(query?: string): string[] {
  if (!query) return [];
  return query
    .toLowerCase()
    .split(/[\s,.:;!?'"()\[\]{}<>/\\+=_`~-]+/)
    .filter((word) => {
      if (!word || STOPWORDS.has(word)) return false;
      if (word.length >= 3) return true;
      if (/[\u4e00-\u9fff]/.test(word)) return true;
      if (/^[a-z]{2}$/.test(word)) return true;
      return false;
    });
}

function extractContextWindow(text: string, query?: string, maxChars = 1200): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;

  const sentences = cleaned
    .split(/(?<=[.!?])\s+|(?<=[。！？\n])\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (sentences.length <= 1) {
    return cleaned.slice(0, maxChars);
  }

  const keywords = extractKeywords(query);
  if (!keywords.length) {
    const fallbackSlice: string[] = [];
    let totalLen = 0;
    for (const s of sentences) {
      const nextLen = (fallbackSlice.length > 0 ? 1 : 0) + s.length;
      if (totalLen + nextLen > maxChars) break;
      fallbackSlice.push(s);
      totalLen += nextLen;
    }
    return fallbackSlice.length ? fallbackSlice.join(" ") : cleaned.slice(0, maxChars);
  }

  const scores = sentences.map((s) => {
    const lower = s.toLowerCase();
    let score = 0;
    for (const kw of keywords) {
      if (lower.includes(kw)) score += 1;
    }
    return score;
  });

  let bestScore = -1;
  let bestChars = 0;
  let bestSlice: string[] = [];

  for (let i = 0; i < sentences.length; i++) {
    let currentChars = 0;
    let currentScore = 0;
    const currentSlice: string[] = [];
    for (let j = i; j < sentences.length; j++) {
      const sentenceLen = (currentSlice.length > 0 ? 1 : 0) + sentences[j].length;
      if (currentChars + sentenceLen > maxChars) break;
      currentChars += sentenceLen;
      currentScore += scores[j];
      currentSlice.push(sentences[j]);
      if (currentScore > bestScore || (currentScore === bestScore && currentScore > 0 && currentChars > bestChars)) {
        bestScore = currentScore;
        bestChars = currentChars;
        bestSlice = [...currentSlice];
      }
    }
  }

  if (bestScore <= 0) {
    const fallbackSlice: string[] = [];
    let totalLen = 0;
    for (const s of sentences) {
      const nextLen = (fallbackSlice.length > 0 ? 1 : 0) + s.length;
      if (totalLen + nextLen > maxChars) break;
      fallbackSlice.push(s);
      totalLen += nextLen;
    }
    return fallbackSlice.length ? fallbackSlice.join(" ") : cleaned.slice(0, maxChars);
  }

  return bestSlice.join(" ").slice(0, maxChars);
}

function extractDateFromUrl(url: string): number | undefined {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const match = path.match(/(?:^|[/_-])(\d{4})[-/_](0[1-9]|1[0-2])[-/_](0[1-9]|[12]\d|3[01])(?=$|[./_-])/);
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      if (year >= 2000 && year <= 2035) {
        return Date.UTC(year, month - 1, day);
      }
    }
    const matchCompact = path.match(/(?:^|[/_-])(\d{4})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?=$|[./_-])/);
    if (matchCompact) {
      const year = Number(matchCompact[1]);
      const month = Number(matchCompact[2]);
      const day = Number(matchCompact[3]);
      if (year >= 2000 && year <= 2035) {
        return Date.UTC(year, month - 1, day);
      }
    }
  } catch {
    // Ignore invalid URLs
  }
  return undefined;
}

function extractDateFromText(text?: string): number | undefined {
  if (!text) return undefined;
  const prefix = text.slice(0, 160);
  const matchCn = prefix.match(/(\d{4})[年/-](0?[1-9]|1[0-2])[月/-](0?[1-9]|[12]\d|3[01])/);
  if (matchCn) {
    const year = Number(matchCn[1]);
    const month = Number(matchCn[2]);
    const day = Number(matchCn[3]);
    if (year >= 2000 && year <= 2035) {
      return Date.UTC(year, month - 1, day);
    }
  }
  const matchEn = prefix.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})\b/i);
  if (matchEn) {
    const timestamp = Date.parse(`${matchEn[1]} ${matchEn[2]}, ${matchEn[3]}`);
    if (!Number.isNaN(timestamp)) return timestamp;
  }
  const matchEu = prefix.match(/\b([0-3]?\d)(?:st|nd|rd|th)?\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{4})\b/i);
  if (matchEu) {
    const day = Number(matchEu[1]);
    const monthStr = matchEu[2];
    const year = Number(matchEu[3]);
    if (year >= 2000 && year <= 2035 && day >= 1 && day <= 31) {
      const timestamp = Date.parse(`${monthStr} ${day}, ${year}`);
      if (!Number.isNaN(timestamp)) return timestamp;
    }
  }
  return undefined;
}

function toPublished(value: unknown, url?: string, text?: string): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e11 ? value : value * 1000;
  }
  if (typeof value === "string" && value) {
    const timestamp = Date.parse(value);
    if (!Number.isNaN(timestamp)) return timestamp;
  }
  if (url) {
    const fromUrl = extractDateFromUrl(url);
    if (fromUrl !== undefined) return fromUrl;
  }
  if (text) {
    const fromText = extractDateFromText(text);
    if (fromText !== undefined) return fromText;
  }
  return undefined;
}

function parseExaBlocks(text: string, query?: string): Result[] {
  const results: Result[] = [];
  for (const block of text.split(/\n\n---\n\n/)) {
    const url = block.match(/^URL:\s*(.+)$/m)?.[1]?.trim() ?? "";
    if (!url) continue;
    const title = block.match(/^Title:\s*(.+)$/m)?.[1]?.trim();
    const published = block.match(/^Published:\s*(.+)$/m)?.[1]?.trim();
    const rawContent = block.match(/^(?:Highlights|Text):\s*\n?([\s\S]*)$/m)?.[1]?.trim() ?? "";
    const content = rawContent ? extractContextWindow(rawContent, query) : undefined;
    results.push({
      url,
      ...(title && title !== "N/A" ? { title } : {}),
      ...(content ? { content } : {}),
      time: {
        published: toPublished(
          published && published !== "N/A" ? published : undefined,
          url,
          rawContent,
        ),
      },
    });
  }
  return results;
}

function normalize(provider: ProviderId, payload: unknown, query?: string): Result[] | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const root = payload as Record<string, unknown>;
  let items: unknown;
  if (provider === "firecrawl") {
    const data = root.data;
    if (!data || typeof data !== "object") return undefined;
    items = (data as Record<string, unknown>).web;
  } else {
    items = root.results ?? (provider === "parallel" ? root.sources : undefined);
  }
  if (!Array.isArray(items)) return undefined;

  const results: Result[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") return undefined;
    const record = item as Record<string, unknown>;
    const url = typeof record.url === "string" ? record.url : "";
    if (!url) continue;

    let rawContent: string | undefined;
    if (provider === "exa") {
      rawContent = typeof record.text === "string"
        ? record.text
        : typeof record.summary === "string"
          ? record.summary
          : undefined;
    } else if (provider === "firecrawl") {
      rawContent = typeof record.description === "string"
        ? record.description
        : typeof record.markdown === "string"
          ? record.markdown
          : undefined;
    } else if (provider === "parallel") {
      rawContent = Array.isArray(record.excerpts)
        ? record.excerpts.filter((value): value is string => typeof value === "string").join(" ")
        : typeof record.excerpt === "string"
          ? record.excerpt
          : typeof record.content === "string"
            ? record.content
            : undefined;
    } else if (typeof record.content === "string") {
      rawContent = record.content
        .split("[...]")
        .map((part) => part.trim())
        .filter(Boolean)
        .join(" ");
    }

    const content = rawContent ? extractContextWindow(rawContent, query) : undefined;
    const metaDate =
      record.publish_date ??
      record.published_date ??
      record.publishedDate ??
      (record.metadata as Record<string, unknown> | undefined)?.publishedTime;

    results.push({
      url,
      ...(typeof record.title === "string" ? { title: record.title } : {}),
      ...(content ? { content } : {}),
      time: {
        published: toPublished(metaDate, url, rawContent),
      },
    });
  }
  return results;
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

const UGC_PATH_PATTERN = /\/(community|forum|forums|thread|threads|comment|comments|feed|discussion|discussions|user-post|questions)\//i;
const UGC_HOST_PATTERN = /(?:^|\.)(community|forum|forums|discuss)\./i;

function isUgcUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (UGC_HOST_PATTERN.test(parsed.hostname)) return true;
    return UGC_PATH_PATTERN.test(parsed.pathname);
  } catch {
    return false;
  }
}

const AUTHORITATIVE_TLD_PATTERN = /\.(gov|edu|mil|int)(\.[a-z]{2})?$/i;
const AUTHORITATIVE_HOST_PATTERN =
  /(?:^|\.)(?:bls\.gov|sec\.gov|federalreserve\.gov|reuters\.com|bloomberg\.com|ft\.com|wsj\.com|nature\.com|sciencemag\.org|arxiv\.org|github\.com|who\.int|un\.org|worldbank\.org|imf\.org|oecd\.org|europa\.eu)$/i;

export function isAuthoritativeUrl(urlStr: string): boolean {
  try {
    const hostname = new URL(urlStr).hostname.toLowerCase();
    return AUTHORITATIVE_TLD_PATTERN.test(hostname) || AUTHORITATIVE_HOST_PATTERN.test(hostname);
  } catch {
    return false;
  }
}

export function matchesDomains(urlStr: string, domains?: string[]): boolean {
  if (!domains || domains.length === 0) return true;
  try {
    const hostname = new URL(urlStr).hostname.toLowerCase();
    return domains.some((d) => hostname === d || hostname.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

export function matchesExcludeDomains(urlStr: string, excludeDomains?: string[]): boolean {
  if (!excludeDomains || excludeDomains.length === 0) return false;
  try {
    const hostname = new URL(urlStr).hostname.toLowerCase();
    return excludeDomains.some((d) => hostname === d || hostname.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

function dedup(
  hits: Result[],
  limit: number,
  sourceType: SourceType = "web",
  freshness?: Freshness,
  domains?: string[],
  excludeDomains?: string[],
  now = Date.now(),
): Result[] {
  const byUrl = new Map<string, Result>();
  const cutoff = cutoffMs(freshness, now);
  // Grace margin of 2 days for timezone/indexing skew
  const minPublished = cutoff !== undefined ? cutoff - 2 * 24 * 3600 * 1000 : undefined;

  for (const hit of hits) {
    const url = safeHttpUrl(hit.url);
    if (!url) continue;
    hit.url = url;

    // Filter UGC URLs if not 'all'
    if (sourceType !== "all" && isUgcUrl(url)) {
      continue;
    }

    // Filter non-authoritative if requested (filter only, preserving discovery order)
    if (sourceType === "authoritative" && !isAuthoritativeUrl(url)) {
      continue;
    }

    // Filter domains if requested
    if (domains && domains.length > 0 && !matchesDomains(url, domains)) {
      continue;
    }

    // Filter excludeDomains if requested
    if (excludeDomains && excludeDomains.length > 0 && matchesExcludeDomains(url, excludeDomains)) {
      continue;
    }

    // Filter stale hits if freshness is requested and published date is known
    if (minPublished !== undefined && hit.time.published !== undefined && hit.time.published < minPublished) {
      continue;
    }

    const existing = byUrl.get(url);
    if (existing) {
      if (!existing.title && hit.title) existing.title = hit.title;
      if (hit.content && hit.content !== existing.content) {
        existing.content = existing.content
          ? `${existing.content} ${hit.content}`.slice(0, 1200)
          : hit.content;
      }
      if (existing.time.published === undefined && hit.time.published !== undefined) {
        existing.time.published = hit.time.published;
      }
      continue;
    }
    byUrl.set(url, hit);
  }
  return [...byUrl.values()].slice(0, limit);
}

function sourceLink(hit: Result): string {
  const label = (hit.title ?? hit.url)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\\`*_\[\]{}()#+.!|~-]/g, "\\$&");
  const destination = hit.url
    .replace(/\\/g, "%5C")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29");
  return `[${label}](${destination})`;
}

const CAP_MARKER_PATTERN = /monthly_cap_reached_bonus_eligible|cap_reached|cap[-_ ]exhausted/i;
const CAP_MAX_DEPTH = 8;
const CAP_MAX_NODES = 256;
const CAP_MAX_PROPERTIES = 512;
const CAP_MAX_CHARS = 16_384;

function capMarker(value: unknown): boolean {
  const visited = new WeakSet<object>();
  let nodes = 0;
  let properties = 0;
  let characters = 0;

  const inspectString = (text: string): boolean => {
    const remaining = CAP_MAX_CHARS - characters;
    if (remaining <= 0) return false;
    const bounded = text.slice(0, remaining);
    characters += bounded.length;
    return CAP_MARKER_PATTERN.test(bounded);
  };

  const visit = (current: unknown, depth: number): boolean => {
    if (typeof current === "string") return inspectString(current);
    if (!current || typeof current !== "object" || depth > CAP_MAX_DEPTH) return false;
    if (visited.has(current)) return false;
    if (nodes >= CAP_MAX_NODES) return false;
    nodes++;
    visited.add(current);

    if (Array.isArray(current)) {
      const length = Math.min(current.length, CAP_MAX_PROPERTIES - properties);
      for (let index = 0; index < length; index++) {
        properties++;
        if (visit(current[index], depth + 1)) return true;
      }
      return false;
    }

    for (const key in current) {
      if (properties >= CAP_MAX_PROPERTIES || characters >= CAP_MAX_CHARS) return false;
      if (!Object.prototype.hasOwnProperty.call(current, key)) continue;
      properties++;
      if (inspectString(key) || visit((current as Record<string, unknown>)[key], depth + 1)) {
        return true;
      }
    }
    return false;
  };

  return visit(value, 0);
}

function statusCode(error: unknown): number | undefined {
  return error instanceof SdkHttpError ? error.status : undefined;
}

function retryable(error: unknown): boolean {
  if (error instanceof SdkHttpError) return error.status >= 500;
  if (error instanceof SdkError) {
    return [
      SdkErrorCode.RequestTimeout,
      SdkErrorCode.ConnectionClosed,
      SdkErrorCode.SendFailed,
      SdkErrorCode.InvalidResult,
      SdkErrorCode.EraNegotiationFailed,
    ].includes(error.code as SdkErrorCode);
  }
  if (error instanceof UnsupportedProtocolVersionError) return true;
  if (error instanceof ProtocolError) {
    return [ProtocolErrorCode.ParseError, ProtocolErrorCode.InternalError].includes(
      error.code as ProtocolErrorCode,
    );
  }
  if (error instanceof DOMException) {
    return error.name === "AbortError" || error.name === "TimeoutError";
  }
  // Fetch reports network failures as TypeError in Node and browsers.
  return error instanceof TypeError;
}

function cooldownSeconds(retryAfter: string | null | undefined, now: number): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0 && seconds <= 3600) {
      return Math.ceil(seconds);
    }
    const date = Date.parse(retryAfter);
    if (!Number.isNaN(date)) return Math.max(1, Math.ceil((date - now) / 1000));
  }
  return DEFAULT_COOLDOWN_S;
}

export async function runSearch(
  opts: {
    query: string;
    provider?: string;
    numResults?: number;
    type?: SearchType;
    freshness?: Freshness;
    sourceType?: SourceType;
    domains?: string[] | string;
    excludeDomains?: string[] | string;
    sessionPath?: string;
  },
  deps?: { env?: Env; now?: number; clientFactory?: ClientFactory },
): Promise<{
  pick: string;
  attempts: string[];
  hits: Result[];
  sources: string[];
  cooldowns: Record<string, string>;
}> {
  const rawQuery = sanitizeQuery(opts.query ?? "");
  if (rawQuery.length < 2) throw new Error("query must be at least 2 chars");
  const domains = parseDomains(opts.domains);
  const excludeDomains = parseDomains(opts.excludeDomains);
  const effectiveQuery = buildEffectiveQuery(rawQuery, domains, excludeDomains);
  const query = effectiveQuery;
  const requested = Number(opts.numResults ?? 8);
  const numResults = Math.trunc(
    Math.min(Math.max(Number.isFinite(requested) ? requested : 8, 1), 20),
  );
  const type: SearchType =
    opts.type === "fast" || opts.type === "deep" ? opts.type : "auto";
  const freshness: Freshness =
    opts.freshness === "year" ||
    opts.freshness === "month" ||
    opts.freshness === "week" ||
    opts.freshness === "day"
      ? opts.freshness
      : "all";
  const sourceType: SourceType =
    opts.sourceType === "all" || opts.sourceType === "authoritative"
      ? opts.sourceType
      : "web";
  const env = deps?.env ?? process.env;
  const now = deps?.now ?? Date.now();
  const factory = deps?.clientFactory ?? defaultClientFactory;
  const session = readSession(opts.sessionPath);
  const attempts: string[] = [];
  const { first, rationale } = pickProvider(opts.provider ?? "auto", session, now);
  attempts.push(`select: ${rationale}`);

  if (!first) {
    const earliest = earliestRetry(session, now);
    if (earliest) attempts.push(`all cooling until ${earliest}`);
    return { pick: rationale, attempts, hits: [], sources: [], cooldowns: session.cooldowns };
  }

  for (const provider of orderFrom(first)) {
    if (isCooling(provider, session, now)) {
      attempts.push(`search: [${query}] via ${provider} -> skipped cooling`);
      continue;
    }
    const deadline = Date.now() + ATTEMPT_TIMEOUT_MS;
    let retries = 0;

    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        attempts.push(`search: [${query}] via ${provider} -> timeout`);
        break;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), remaining);
      const attempt = factory(ENDPOINT[provider], headersFor(provider, env), {
        versionNegotiation: { mode: "auto" },
      });
      const { client, transport } = attempt;
      try {
        await client.connect(transport as never, {
          timeout: remaining,
          signal: controller.signal,
        } as never);
        const result = (await client.callTool(
          { name: TOOL[provider], arguments: toolArgs(provider, query, numResults, type, freshness, now) },
          { timeout: Math.max(1, deadline - Date.now()), signal: controller.signal } as never,
        )) as Record<string, unknown>;
        const structured = result.structuredContent;
        const textParts = Array.isArray(result.content)
          ? result.content
              .filter(
                (item): item is { type: "text"; text: string } =>
                  !!item &&
                  typeof item === "object" &&
                  (item as Record<string, unknown>).type === "text" &&
                  typeof (item as Record<string, unknown>).text === "string",
              )
              .map((item) => item.text.slice(0, 16_000))
          : [];
        const text = textParts.join("\n").slice(0, 32_000);

        if (provider === "tavily" && (capMarker(structured) || capMarker(text))) {
          session.cooldowns[provider] = new Date(now + TAVILY_CAP_COOLDOWN_S * 1000).toISOString();
          attempts.push(`search: [${query}] via ${provider} -> cap-exhausted, cooldown 24h`);
          break;
        }
        if (result.isError === true) {
          attempts.push(`search: [${query}] via ${provider} -> error mcp-tool-error no retry`);
          break;
        }

        let hits: Result[] | undefined;
        if (structured !== undefined) {
          hits = normalize(provider, structured, rawQuery);
          if (!hits && text) {
            try {
              hits = normalize(provider, JSON.parse(text) as unknown, rawQuery);
            } catch {
              // Ignore malformed text fallback.
            }
          }
          if (hits) hits = dedup(hits, numResults, sourceType, freshness, domains, excludeDomains, now);
        } else if (provider === "exa" && text) {
          hits = dedup(parseExaBlocks(text, rawQuery), numResults, sourceType, freshness, domains, excludeDomains, now);
        } else if (text) {
          try {
            hits = dedup(
              normalize(provider, JSON.parse(text) as unknown, rawQuery) ?? [],
              numResults,
              sourceType,
              freshness,
              domains,
              excludeDomains,
              now,
            );
          } catch {
            // Ignore malformed text fallback.
          }
        }

        if (!hits) {
          attempts.push(`search: [${query}] via ${provider} -> error malformed-result no retry`);
          break;
        }
        if (!hits.length) {
          attempts.push(`search: [${query}] via ${provider} -> zero-results no retry`);
          break;
        }

        attempts.push(`search: [${query}] via ${provider} -> ok ${hits.length}`);
        session.sticky = provider;
        writeSession(opts.sessionPath, session);
        return {
          pick: rationale,
          attempts,
          hits,
          sources: hits.map(sourceLink),
          cooldowns: session.cooldowns,
        };
      } catch (error) {
        const status = statusCode(error);
        if (status === 429) {
          const seconds = cooldownSeconds(attempt.retryAfter?.(), now);
          session.cooldowns[provider] = new Date(now + seconds * 1000).toISOString();
          attempts.push(`search: [${query}] via ${provider} -> 429 cooldown ${seconds}s`);
          break;
        }
        const canRetry = retries === 0 && Date.now() < deadline && retryable(error);
        const category =
          error instanceof DOMException && error.name === "AbortError"
            ? "timeout"
            : `error ${status ?? "mcp"}`;
        attempts.push(
          `search: [${query}] via ${provider} -> ${category} ${canRetry ? "retry" : "no retry"}`,
        );
        if (!canRetry) break;
      } finally {
        clearTimeout(timer);
        try {
          await transport.terminateSession();
        } catch {
          // Cleanup must not mask the search result or primary failure.
        }
        try {
          await client.close();
        } catch {
          // Cleanup must not mask the search result or primary failure.
        }
        try {
          await transport.close();
        } catch {
          // Cleanup must not mask the search result or primary failure.
        }
      }
      retries++;
    }
  }

  if (PROVIDERS.every((provider) => isCooling(provider, session, now))) {
    const earliest = earliestRetry(session, now);
    if (earliest) attempts.push(`all cooling until ${earliest}`);
  }
  writeSession(opts.sessionPath, session);
  return { pick: rationale, attempts, hits: [], sources: [], cooldowns: session.cooldowns };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);
  try {
    const requested = args.numResults === undefined ? 8 : Number(args.numResults);
    const domains = args.domains ? args.domains.split(",") : undefined;
    const excludeDomains = (args["exclude-domains"] ?? args.excludeDomains)
      ? (args["exclude-domains"] ?? args.excludeDomains).split(",")
      : undefined;
    const result = await runSearch({
      query: args.query ?? args.q ?? "",
      provider: args.provider ?? "auto",
      numResults: Number.isFinite(requested) ? requested : 8,
      type: args.type as SearchType,
      freshness: args.freshness as Freshness,
      sourceType: (args["source-type"] ?? args.sourceType) as SourceType,
      domains,
      excludeDomains,
      sessionPath: args.session,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

function isDirectInvocation(): boolean {
  if (process.argv[1] === undefined) return false;
  try {
    const resolvedArgv = fs.realpathSync(process.argv[1]);
    return import.meta.url === pathToFileURL(resolvedArgv).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isDirectInvocation()) void main();
