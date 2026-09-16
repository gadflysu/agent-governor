---
name: agy-subagent
description: >
  Call Antigravity CLI (agy) as an autonomous subagent for code exploration,
  planning, implementation, or testing. Covers direct CLI invocation, adaptive
  sandbox detection, rational mode selection (plan vs accept-edits), structured
  JSON output, and multi-turn session continuation.
---

# AGY Subagent Skill

Use this skill when you need to delegate code exploration, research, implementation, or testing to Google Antigravity CLI (`agy`) as an autonomous subagent.

## 1. Golden Rules

1. **Direct Native Invocation**: Call `agy` directly using the `bash` tool. Do not wrap calls in obfuscated intermediary scripts; keep all flags and arguments 100% visible and auditable in the tool call.
2. **Adaptive Sandbox & Permissions**:
   - **If Codex is Sandboxed**: Omit `--sandbox`, pass `--dangerously-skip-permissions`.
   - **If Codex is NOT Sandboxed**: Pass `--sandbox`, omit `--dangerously-skip-permissions`.
3. **Rational Mode Selection**: Always explicitly pick `--mode=plan` (read-only) or `--mode=accept-edits` (modification). Never leave mode ambiguous.
4. **Structured Output**: Always use `--output-format json` for non-interactive execution, or `stream-json` for real-time progress.
5. **Session Continuation**: Always record the returned `conversation_id` so you can continue or repair the session via `--conversation <id>` without re-sending historical context.

---

## 2. Sandbox Detection & Invocation Decision

On macOS, nested Seatbelt sandboxes are prohibited by the kernel (`Operation not permitted`, exit code 71). If Codex is already running inside a Seatbelt sandbox, running `agy --sandbox` will fail and cause `agy` to auto-deny commands.

### Quick Sandbox Probe

Run this one-liner before calling `agy` if you are unsure of your sandbox status:

```bash
sandbox-exec -p '(version 1) (allow default)' /usr/bin/true 2>/dev/null && echo "HOST" || echo "SANDBOXED"
```

### The Invocation Decision

```bash
# Case A: Codex is running SANDBOXED (Codex outer Seatbelt guards the system)
agy -p "$(cat <<'EOF'
<your prompt>
EOF
)" --mode=<plan|accept-edits> --dangerously-skip-permissions --output-format json [--add-dir <workspace_path>]

# Case B: Codex is running on HOST / UNSANDBOXED (agy Seatbelt guards the system)
agy -p "$(cat <<'EOF'
<your prompt>
EOF
)" --mode=<plan|accept-edits> --sandbox --output-format json [--add-dir <workspace_path>]
```

---

## 3. Rational Mode Selection (`--mode`)

Explicitly choose `--mode` based on the operational boundary of the task:

| Mode | When to Use | Capabilities & Guardrails |
| :--- | :--- | :--- |
| **`--mode=plan`** | **Read-Only / Research**:<br>• Architectural exploration<br>• Finding symbols and dependencies<br>• Analyzing error logs and diagnosing bugs<br>• Code review and planning | **Safe-by-default**. File modification tools are disabled. Commands cannot alter repository state. Prevents accidental side effects. |
| **`--mode=accept-edits`** | **Implementation / Testing**:<br>• Writing new features or fixes<br>• Refactoring code across files<br>• Running builds, linters, or test suites that generate artifacts | **Modifications permitted**. Subagent can edit files and execute terminal commands within the specified workspace. |

---

## 4. Standard Invocation Patterns

### Pattern A: Standard One-Shot Execution

Use Bash heredocs to safely pass prompts containing single/double quotes, newlines, or code blocks:

```bash
agy -p "$(cat <<'EOF'
Analyze the authentication flow in auth/service.go and summarize the token validation logic.
EOF
)" --mode=plan --sandbox --output-format json --add-dir "$PWD"
```

#### Expected JSON Output
`agy` writes a single JSON payload to `stdout`:
```json
{
  "conversation_id": "00000000-0000-4000-8000-000000000001",
  "status": "SUCCESS",
  "response": "Summary of authentication flow...",
  "duration_seconds": 4.12,
  "num_turns": 1,
  "usage": {
    "input_tokens": 12500,
    "output_tokens": 620,
    "thinking_tokens": 580,
    "total_tokens": 13120
  }
}
```

### Pattern B: Multi-Turn Conversation Resumption (Follow-up / Repair)

Every run outputs a `conversation_id`. To follow up, request corrections, or iterate:

```bash
agy -p "$(cat <<'EOF'
In your previous analysis of auth/service.go, check how expired tokens are refreshed.
EOF
)" --conversation "00000000-0000-4000-8000-000000000001" --mode=plan --sandbox --output-format json
```

`agy` automatically restores the conversation context from its local store.

### Pattern C: Enforcing Strict JSON Output (`--json-schema`)

When Codex needs typed data rather than markdown:

```bash
agy -p "$(cat <<'EOF'
Inspect src/index.ts and report exported symbols.
EOF
)" --mode=plan --sandbox --output-format json \
   --json-schema '{"type":"object","properties":{"symbols":{"type":"array","items":{"type":"string"}},"has_default_export":{"type":"boolean"}},"required":["symbols","has_default_export"]}'
```

The parsed result is injected directly into `"structured_output"` in the JSON result:
```json
{
  "conversation_id": "...",
  "status": "SUCCESS",
  "structured_output": {
    "symbols": ["AuthClient", "TokenProvider"],
    "has_default_export": false
  }
}
```

### Pattern D: Real-Time Event Streaming (`stream-json`)

For long-running tasks where progress needs to be monitored line-by-line:

```bash
agy -p "Run tests and refactor module" --mode=accept-edits --sandbox --output-format stream-json
```

Emits typed NDJSON lines:
- `{"event": "init", ...}`
- `{"event": "step_update", "step_update": {"step_type": "tool_call", ...}}`
- `{"event": "result", "result": {"status": "SUCCESS", ...}}`

---

## 5. Critical Flags Reference

| Flag | Recommended Value | Notes |
| :--- | :--- | :--- |
| `-p`, `--print` | `"<prompt>"` | Executes prompt non-interactively to completion. |
| `--mode` | `plan` \| `accept-edits` | Controls tool permissions (read-only vs read-write). |
| `--output-format` | `json` \| `stream-json` | Machine-readable output on stdout. |
| `--sandbox` | (flag) | Use on host. Omit when Codex is already sandboxed. |
| `--dangerously-skip-permissions` | (flag) | Use when Codex is sandboxed. Omit on host. |
| `--add-dir` | `<path>` | Explicitly scopes target workspace directory. |
| `--conversation` | `<uuid>` | Resumes a previous conversation by ID. |
| `-c`, `--continue` | (flag) | Resumes the most recent conversation. |
| `--json-schema` | `'<schema>'` | Constrains model output to a strict JSON schema. |
| `--print-timeout` | e.g. `10m0s` | Overrides default 5-minute timeout. |
| `--model` | `<model_id>` | Overrides default model (e.g. `gemini-3.8-flash-high`). |

---

## 6. Error Handling & Recovery

1. **`"status": "ERROR"`**: Check the `"error"` field in the JSON response for provider error, network timeout, or quota exhaustion.
2. **`denied_actions`**: If the JSON response contains `denied_actions: [{"action": "unsandboxed"}]`, you passed `--sandbox` while already inside an outer sandbox, or forgot `--dangerously-skip-permissions` under a sandboxed host. Re-verify with the sandbox probe.
3. **Timeout**: If the command hits the timeout, re-run with `--print-timeout 15m0s`.
