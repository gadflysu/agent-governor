# Failover Policy Reference

Code Mode behavior: the deterministic loop is compiled into
`scripts/websearch-codemode.ts`. The agent keeps no conversational state;
`session.json` (`{sticky, cooldowns}`) is the only store.

## Selection

- Pinned: `websearch.provider: exa | firecrawl | parallel | tavily` tries that
  provider first and skips random selection. If it is cooling or fails, continue
  through the remaining providers in the same bounded pass.
- Random: pick uniformly from available providers. In code via `Math.random()`
  over non-cooling engines (keyed or anonymous); log it, e.g.
  `pick: random firecrawl (2 of 4)`.
- Session-sticky: `session.json.sticky` holds the last working provider until
  it enters cooldown.

## Retry matrix

| Signal | Action |
| --- | --- |
| HTTP 429 | Cooldown this provider, fail over to next available |
| Timeout / 5xx | One same-provider retry, then fail over |
| 401 / 403 / 400 | No retry on this provider; fail over or report credentials |
| MCP JSON-RPC error / `result.isError` / empty or unparseable result | No retry on this provider; fail over |
| All cooling | Fail immediately with earliest retry time |

## Cooldown

- Duration: `Retry-After` response seconds when present and valid, else 60s.
- Scope: `session.json.cooldowns`. A cooled provider is skipped until its deadline passes.
- Moving to a new session clears `sticky` but keeps noted cooldowns if the
  workspace is shared (same `session.json`).

## Attempt log

Keep one compact line per search so the next turn can rehydrate:

```text
search: [query] via [provider] -> ok [n] | 429 cooldown 60s | error [code]
```

## Delegated loop (subagent runs code once)

The caller resolves the skill root from the loaded `SKILL.md`, substitutes
that absolute path into `[skill_root]/scripts/websearch-codemode.ts`, and sends
it to the subagent. The brief carries at most the query, `auto` or a pinned
provider, `numResults`, `type`, `session.json` path, and the
`builtin: [absent | failed]` precondition.

Code loop (the builtin is already established absent or failed by the
caller before invocation — never attempt it here):

```ts
session = load(sessionPath);               // {sticky, cooldowns}
first = select(pinned ?? sticky ?? random(available - cooling));
for (p of [first, ...rest]) {              // at most one full pass
  if (cooling(p)) continue;
  for (attempt = 1; attempt <= 2; attempt++) {
    res = await fetchWithTimeout(buildRequest(p), 25_000);
    if (429) { cooldown(p); break; }       // fail over, no retry
    if (timeout || 5xx) { if (first try) continue; else break; }
    if (401/403/400) break;                // no retry
    if (mcp.error || mcp.result.isError) break;
    hits = dedup(normalize(res));
    if (isMcp(res) && hits.length === 0) break;
    return done(hits, sticky = p);
  }
}
persist(session); return emptyWithEarliestRetry();
```

Raw bodies never leave the code runtime. Return selection rationale, full
attempt log, normalized hits, and `Sources:` links.

Attempt budget guard: at most two attempts per engine (one retry only for
timeout/5xx), at most one full pass over all four engines, then stop. When
subagents are unavailable, run the same script inline.

## Permissions and disable

- Treat the query string as the permission resource for `websearch`.
- Ask before searches not explicitly allowed by host policy.
- `websearch: false` removes the tool; report search unavailable instead of
  working around it.
- Redact keys, tokens, account IDs, and raw auth headers in every report.

## Worked example

```text
search: [bun latest release 2026] via random pick tavily (1 of 4) -> 429 cooldown 60s
search: [bun latest release 2026] via exa -> ok 8
cooldowns: tavily until 12:04:30Z
```
