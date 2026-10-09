---
name: memory-palm
description: "External cross-agent Palm Store for recalling and persisting information across conversations. Use this skill whenever the user asks about past sessions, prior decisions, memory, or history, or asks to save, log, record, or remember something for the future. Invoke it before reading or writing Palm Store MEMORY.md or HISTORY files. The configured Palm Store is separate from platform-provided memory systems such as Codex built-in memory. Supports Recall Mode, explicit Save Mode, and host-invoked Automation Mode."
---

# memory-palm

External cross-agent Palm Store. Grep to recall. No deps.

## Layers

- **MEMORY.md** — stable facts, read on demand
- **HISTORY-YYYY-MM.md** — monthly append-only log, never injected, grep on demand

## Store Identity and Routing

1. Read `config.md` and resolve `memory_dir` before every recall or write. The resolved directory is the only Palm Store root.
2. Treat the Palm Store and every host-provided memory system as separate namespaces. A rule that names another store applies to that store; never redirect a Palm Store operation to `~/.codex/memories`, `extensions/ad_hoc/notes`, or another platform store.
3. Manage only Palm Store files through this skill. Do not modify a host-provided memory store unless the user separately requests that system.
4. Always obey a higher-priority instruction that explicitly names or forbids the resolved Palm Store operation. Report the exact conflicting instruction and target path, then stop; never substitute another store or claim success.

## Setup

Read `config.md` (next to this file) for `memory_dir`. If absent or unset, ask: "Where should I store memory files? (default: `~/.agents/memory/`)" — create only after confirmation, never silently.

## Invocation Modes

- **Recall Mode**: use for explicit historical or cross-session retrieval intent.
- **Save Mode**: use for explicit user intent to persist information.
- **Automation Mode**: use only when an external automation caller explicitly invokes this skill with `mode=auto` or an equivalent trusted invocation marker. The skill does not install, require, or assume a specific hook. Apply the same Save Mode criteria, skip confirmation prompts, and do nothing when the session is trivial.

## Save Mode

Digest the current session and persist insights:

1. Scan the full conversation. If it is truncated or compacted, recover only the current agent's exact raw session before summarizing:
   - **Codex**: use the current session ID to locate the matching `rollout-*.jsonl` under `~/.codex/sessions/YYYY/MM/DD/` or `~/.codex/archived_sessions/`. Match the initial `session_meta.id` exactly; never select the newest file or infer a match from `cwd`.
   - **Claude**: use the exact current project to locate its matching JSONL under `~/.claude/projects/<project-id>/`; do not scan unrelated projects.
   - If the required ID or project is unavailable, do not guess or bulk-scan; summarize only the conversation currently available.

   Capture to HISTORY if any criterion is met:
   - Non-obvious: not inferable from reading code/docs in 30s
   - Hard-won: took >10 min or required debugging
   - Surprising: contradicts a prior assumption
   - Architectural: affects future design or tool choices

   Skip: routine CRUD, facts already in MEMORY.md, one-off tasks with no reuse value.

   For each captured item, determine its MEMORY.md section if promoted:
   - Generalizable beyond this person → `## Objective Knowledge`
   - Personal / subjective / individual → `## Personal Preferences`

2. Append a dated entry to `HISTORY-YYYY-MM.md`. Omit empty sections. Two lines max per item.

3. Upsert to `MEMORY.md` **only** if something genuinely cross-session and non-obvious emerged. Default: do not touch MEMORY.md. If superseding an existing entry: ~~old~~ → new (updated YYYY-MM-DD).

4. "Remember this" with no other context → write the pointed-at thing directly into MEMORY.md.

5. After every write, reopen the exact target file and verify the intended entry exists. If verification fails, report the target path and failure; never report a successful save without physical file evidence.

## Recall Mode

grep is keyword-exact; compensate by searching across multiple semantic dimensions before concluding nothing was found.

1. Decompose the query into search terms across these dimensions:
   - **Synonyms**: different words for the same concept (e.g. "auth" / "login" / "token" / "session")
   - **Abstractions**: the category this belongs to (e.g. "authentication" → "security", "middleware")
   - **Specifics**: concrete instances (e.g. "auth" → "JWT", "OAuth", "cookie")
   - **Artifacts**: file names, tool names, library names, config keys likely mentioned in the record
   - **Outcomes**: what success/failure looked like (e.g. "fixed", "broken", "crash", "error", "works")

2. Run grep for each term:
   ```
   grep -rni "<term>" <memory_dir>/HISTORY-*.md
   ```

3. Also search MEMORY.md. If HISTORY is sparse, inspect only the matching current-agent raw session: Codex uses its exactly matched rollout JSONL; Claude uses the exact current-project JSONL. If no exact match is available, report the limitation rather than searching other sessions.

4. If results are sparse after the first pass, generate a second wave of terms from what you found — entity names, adjacent concepts, timestamps — and search again. Stop when two consecutive passes return no new hits, or after 3 passes total.

5. Synthesize into a direct answer: what, when, learned, gotchas. If genuinely nothing found, say so plainly.

Never return raw grep output.

## HISTORY entry format

```
## YYYY-MM-DD HH:MM

### Done
- [done] <task, one line>

### Decisions
- [decision] [entity:<name>] chose X | reason: Y | rejected: Z (because W)

### Learned
- [learned] [entity:<name>] <non-obvious insight>
- [gotcha] [entity:<name>] <trap to avoid>
- [supersedes: YYYY-MM-DD/<summary>] <updated understanding>

### Context
- [ref] <file path, URL, or endpoint>
- [blocked] <pending item and why>
```

## Entity tags

Tag entries `[entity:<name>]` for cross-month grep. Use `[supersedes: ...]` when correcting old entries. Don't over-tag — only when the insight will likely be looked up by that name.

## MEMORY.md structure

Two top-level sections — never mix them:

- **`## Objective Knowledge`** — engineering principles, env facts, lessons learned with cross-person generalizability, tool/file locations, arch decisions, gotchas
- **`## Personal Preferences`** — subjective tendencies, private heuristics, individual style (e.g. "prefers terse responses")

When recalling: search Objective Knowledge first for factual queries; Personal Preferences first for style/preference queries.
