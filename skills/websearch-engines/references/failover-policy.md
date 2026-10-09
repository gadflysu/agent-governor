# Failover Policy Reference

The Code Mode loop runs from the bundled
`scripts/websearch-codemode.mjs`. The caller delegates one invocation to one
worker and receives a compact normalized result. The parent keeps no search
state; `session.json` stores `{ sticky, cooldowns }`. If delegation is
unavailable, inline execution uses the same bundle and behavior.

## Provider selection

- A pinned provider is tried first. If it is cooling or fails, continue once
  through the remaining providers in the same pass.
- Otherwise, reuse the session-sticky provider while it is available. With no
  usable sticky choice, select uniformly from providers outside cooldown.
- A provider becomes sticky only after a non-empty normalized success.

## Attempt and retry policy

Each provider gets one shared 25-second budget for connection and tool call,
including any same-provider retry. A fresh MCP client and Streamable HTTP
transport are created for each attempt. Protocol version negotiation is
explicitly automatic. The known tool is called directly; production does not
run `listTools()`. Client and transport cleanup runs in `finally` and cannot
replace the primary result or error.

| Outcome | Same-provider retry | Next provider |
| --- | --- | --- |
| Timeout, network failure, negotiation failure, malformed protocol result, or HTTP 5xx | Once, only if the shared 25-second budget remains | After retry fails or budget expires |
| HTTP 429 | No | Yes; set cooldown |
| Tavily cap marker | No | Yes; set 24-hour cooldown |
| HTTP 400, 401, or 403; unknown tool; invalid arguments | No | Yes |
| MCP `isError`, malformed tool output, or valid zero-result response | No | Yes |
| Non-empty normalized result | No | Return success and set sticky provider |

Any failure or empty result leaves sticky selection unchanged. If every
provider is cooling or fails, return an empty compact result with redacted
attempt diagnostics and the earliest cooldown deadline. MCP is the only
transport used by the runtime.

## Cooldowns and diagnostics

For HTTP 429, use a valid `Retry-After` value when present; otherwise use 60
seconds. Tavily cap exhaustion uses 24 hours. Cooldowns live in
`session.json.cooldowns`; cooling providers are skipped until their deadline.
Logs may include the query and bounded error category, but never API keys,
request headers, raw MCP frames, or complete provider payloads.

Example:

```text
search: [query] via random exa (1 of 4) -> 5xx retry
search: [query] via exa -> 5xx no retry
search: [query] via firecrawl -> ok 8
```

## Delegate and inline execution

Resolve the absolute directory containing the loaded `SKILL.md` as
`[skill_root]`. The delegated worker runs exactly one invocation of
`node "[skill_root]/scripts/websearch-codemode.mjs"` with the query, provider,
result count, type, and session path. It returns the selection rationale,
compact attempt lines, normalized hits, and source links. It keeps raw tool
content within the runtime.

When no worker is available, run that same bundle inline. Both paths share
selection, retry, cooldown, normalization, deduplication, URL validation,
Markdown source escaping, and session persistence. See the
[provider reference](providers.md) for the fixed endpoint, auth, and argument
matrix.
