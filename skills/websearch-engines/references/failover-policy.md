# Failover Policy Reference

V2-parity behavior for a no-runtime skill. The agent keeps all state in the
conversation because there is no daemon or shared store.

## Selection

- Pinned: `websearch.provider: exa | firecrawl | parallel | tavily` uses that
  provider and skips random selection.
- Random: pick uniformly from providers with usable credentials. Without code
  execution, use any fair manual pick (die roll, host random, or first-letter
  hash) and state it, e.g. `random pick: firecrawl (2 of 4)`.
- Session-sticky: keep the picked provider for later queries in the same
  session until it enters cooldown.

## Retry matrix

| Signal | Action |
| --- | --- |
| HTTP 429 | Cooldown this provider, fail over to next available |
| Timeout / 5xx | One same-provider retry, then fail over |
| 401 / 403 / 400 | No retry on this provider; fail over or report credentials |
| All cooling | Fail immediately with earliest retry time |

## Cooldown

- Duration: `Retry-After` response seconds when present and valid, else 60s.
- Scope: per workspace/conversation. Note it inline, e.g.
  `tavily cooling until 12:04:30Z`.
- A cooled provider is skipped by random selection until its deadline passes.
- Moving to a new session clears stickiness but keeps noted cooldowns if the
  workspace is shared.

## Attempt log

Keep one compact line per search so the next turn can rehydrate:

```text
search: [query] via [provider] -> ok [n] | 429 cooldown 60s | error [code]
```

## Delegated loop (subagent owns everything)

The subagent owns selection, attempts, cooldown state, and failover end to
end within its run. The parent brief carries at most the query, `auto` or a
pinned provider, `numResults`, `type`, known cooldowns, and the `builtin:
[absent | failed]` precondition; the subagent builds and keeps its own
cooldown map regardless.

Subagent loop (the builtin is already established absent or failed by the
caller before invocation — never attempt it here):

1. Resolve credentials per engine from env or host integration at call time.
2. Select: pinned provider wins; else uniform random over credentialed
   engines; stay sticky until that engine cools down.
3. Attempt with 25s timeout; apply the retry matrix; record cooldowns.
4. Fail over across all four engines until hits arrive or every engine is
   exhausted or cooling; then stop and report.
5. Return selection rationale, full attempt log, normalized hits, and
   `Sources:` links. Raw bodies never leave the subagent context.

Attempt budget guard: at most two attempts per engine (one retry only for
timeout/5xx), at most one full pass over all four engines, then stop. When
subagents are unavailable, the parent follows the same loop inline but still
truncates raw output before reasoning over it.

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
