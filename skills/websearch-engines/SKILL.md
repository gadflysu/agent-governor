---
name: websearch-engines
description: >
  Backup web search across exa, firecrawl, parallel, and tavily with random
  selection, retry, and cooldown failover. Use ONLY when the agent has no
  builtin websearch tool or when builtin search calls fail or error; otherwise
  prefer the builtin tool. Covers current docs, releases, or facts beyond the
  model cutoff.
license: MIT
metadata:
  version: "0.5.1"
  author: "sd"
  compatibility: "codex, claude-code, agy, opencode"
---

# Websearch Engines

No-runtime backup skill. It runs only when the host has no builtin
websearch tool or when builtin search calls fail or error — that routing
decision belongs to the caller, before this skill is invoked. Inside the
skill there is no builtin attempt: the builtin is taken as already absent
or failed. The whole backup loop — engine selection, credential checks,
attempts, retry, cooldown failover, normalization — runs inside one
subagent. The parent only sends a compact brief and renders the returned
hits. No scripts, no key storage, no raw payloads in the parent context.

Read `references/providers.md` for endpoints and result schema, then
`references/failover-policy.md` for the loop the subagent owns.

## Golden Rules

1. **Never store keys.** Keys are read from the environment or host
   integration at call time, inside the subagent. Never print, log, or quote
   key values anywhere.
2. **Parent briefs, subagent decides.** The parent must not pre-check
   credentials, pick engines, or probe endpoints. Selection and failover
   belong to the subagent.
3. **One query, one provider per attempt.** Fail over only on retryable
   failure, per the loop contract.
4. **Cite sources.** Every factual answer ends with a `Sources:` section using
   `[Title](https://example.com)` markdown links from the normalized results.
5. **Use current year.** When the query concerns recent events, append the
   current year instead of a past year.
6. **Backup position.** The caller tries the host builtin websearch tool
   first and invokes this skill only on absent or failing builtin. Inside
   the skill, never attempt the builtin — it is taken as already failed.

## Delegate everything (default path)

Send one subagent this brief and nothing else:

```text
task: websearch [query] | provider: [pinned id or auto] |
numResults: [n] type: [auto] | cooldowns: [known ones, or none] |
builtin: [absent | failed with error code]
policy: references/failover-policy.md loop; redact all credentials
```

The subagent owns the full loop: credential check, engine selection
(pinned, else uniform random over credentialed engines, session-sticky
until cooldown), attempts with 25s timeout, retry matrix, cooldown map,
failover across all four engines, dedup and normalization. The `builtin`
line records the caller-side precondition; the subagent never re-tries the
builtin itself. It returns only:

1. Selection rationale, e.g. `pick: random exa (2 of 4)`.
2. Attempt-log lines, e.g.
   `search: [query] via exa -> ok [n] | 429 cooldown 60s | error [code]`,
   plus current cooldown notes.
3. Normalized hits and the `Sources:` links.

Raw provider payloads, SSE dumps, and full command output stay in the
subagent context. The parent renders the answer from the returned hits.

Parent session state: subagents are discarded after each run, so stickiness
lives with the parent. After every search, retain one line — `sticky:
[provider], cooldowns: [...]` — and include it in the next brief. The
subagent keeps using the sticky provider unless it is cooling or exhausted,
then re-picks, reports the switch, and the parent updates its retained line.

## Inline fallback (no subagents only)

Only when the host has no subagents or background tasks, run this loop
inline, still truncating raw output before reasoning over it:

1. **Select:** pinned `websearch.provider` wins; else uniform random over
   credentialed engines; sticky until cooldown. See
   [failover-policy.md](references/failover-policy.md).
2. **Execute:** provider REST directly per
   [providers.md](references/providers.md), 25s timeout — the builtin is
   already established absent or failed before invocation, so there is
   nothing to try first. `webfetch` only
   expands a URL already found by search.
3. **Retry:** 429 → cooldown (`Retry-After` else 60s) and fail over; timeout
   or 5xx → one same-provider retry then fail over; 4xx non-429 or auth
   error → no retry, fail over or report credentials; all cooling → fail
   immediately with earliest retry time. Never busy-loop.
4. **Normalize and answer:** hits converge to
   `{url, title?, content?, time{published?}}`, deduped by exact URL in
   discovery order, first non-empty title kept; `content` is an attributed
   summary, never a verbatim dump; zero grounded sources is reported
   plainly. Then append:

```text
Sources:
- [Title 1](https://example.com/1)
- [Title 2](https://example.com/2)
```
