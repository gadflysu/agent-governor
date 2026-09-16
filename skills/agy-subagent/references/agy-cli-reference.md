# AGY CLI Reference & Protocol Specification

## 1. CLI Commands & Options

### Invocation Flags
- `-p`, `--print "<prompt>"`: Run a single prompt non-interactively to completion and print the output.
- `--mode <plan|accept-edits>`:
  - `plan`: Read-only / planning mode. Disables file writes and command mutations.
  - `accept-edits`: Permits file edits and command execution.
- `--output-format <text|json|stream-json>`:
  - `text`: Default plain text output.
  - `json`: Returns a single JSON object upon completion.
  - `stream-json`: Real-time NDJSON stream of lifecycle events.
- `--json-schema '<schema>'` or `--json-schema <path>`:
  - Enforces a JSON schema on the output. Parsed into `structured_output`.
- `--sandbox`: Enables macOS Seatbelt terminal sandbox.
  - *Caution*: Do not use if already running inside an outer Seatbelt sandbox (Codex sandbox).
- `--dangerously-skip-permissions`: Bypasses interactive confirmation prompts.
  - *Use*: Required when running headlessly inside an already sandboxed Codex environment.
- `--add-dir <path>`: Adds directory to workspace context (can be specified multiple times).
- `--conversation <id>`: Resumes a specific previous conversation by ID.
- `-c`, `--continue`: Resumes the most recent conversation in the current workspace.
- `--model <model_id>`: Overrides model (e.g., `gemini-3.8-flash-high`, `gemini-3.7-flash-high`, `claude-sonnet-4-6`).
- `--effort <low|medium|high>`: Overrides reasoning effort level.
- `--print-timeout <duration>`: Overrides execution timeout (default: `5m0s`, e.g., `10m0s`, `15m0s`).

### Subcommands
- `agy models`: Lists available models and their identifiers.
- `agy agents`: Lists available specialized agents.
- `agy changelog`: Displays latest CLI release notes.

---

## 2. JSON Output Schema (`--output-format json`)

```json
{
  "conversation_id": "uuid-v4-string",
  "status": "SUCCESS" | "ERROR",
  "response": "Final text output from the agent",
  "duration_seconds": 12.34,
  "num_turns": 1,
  "structured_output": { ... },
  "usage": {
    "input_tokens": 12000,
    "output_tokens": 500,
    "thinking_tokens": 450,
    "cache_read_tokens": 8000,
    "total_tokens": 12500
  },
  "denied_actions": [
    {
      "action": "unsandboxed",
      "display_name": "RunCommand"
    }
  ]
}
```

---

## 3. NDJSON Stream Events (`--output-format stream-json`)

### Event: `init`
```json
{
  "event": "init",
  "conversation_id": "uuid-v4-string",
  "init": {
    "cwd": "/path/to/cwd",
    "tools": ["run_command", "view_file", "write_to_file", "grep_search", ...],
    "permission_mode": "proceed-in-sandbox"
  }
}
```

### Event: `step_update`
```json
{
  "event": "step_update",
  "step_update": {
    "conversation_id": "uuid-v4-string",
    "step_index": 1,
    "state": "ACTIVE" | "DONE",
    "step_type": "agent_response" | "tool_call" | "user_input",
    "text_delta": "partial token streaming chunk",
    "duration_seconds": 1.23,
    "usage": { ... }
  }
}
```

### Event: `result`
```json
{
  "event": "result",
  "result": {
    "conversation_id": "uuid-v4-string",
    "status": "SUCCESS" | "ERROR",
    "response": "Final completed response",
    "duration_seconds": 8.45,
    "num_turns": 1,
    "usage": { ... }
  }
}
```

---

## 4. Exit Codes & Status Handling

- `0`: Success. Check `status == "SUCCESS"`.
- `1` or non-zero: Error occurred. Common causes:
  - Tool permission denied (`denied_actions` present).
  - Timeout exceeded (`--print-timeout`).
  - Model API rate limit or authentication issue.
