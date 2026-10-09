---
name: agy-session-unlock
description: >-
  Diagnose, inspect, and safely unlock locked Google Antigravity (agy) CLI and IDE sessions on macOS.
  Use when an agy session is locked by another process, fails to resume ("conversation is locked",
  turn timeout, or active writer conflict), or when the user asks to inspect, plan, or safely
  terminate the process holding an agy session lock. Features first-class tmux topology discovery.
---

# Antigravity (agy) Session Unlock

This skill provides a standardized, safe procedure to diagnose locked Google Antigravity (`agy`) CLI and IDE sessions on macOS, identify their semantic runtime host (including exact `tmux` pane and window coordinates or remote SSH/Rootshell links), evaluate in-flight execution safety, cleanly terminate holding processes via graceful signal escalation, clean up child helpers, and verify that the session is unlocked and ready to resume.

## When to Use This Skill

Activate this skill whenever:
- A user reports a locked `agy` session or conversation.
- Resuming a conversation via `agy --conversation <id>` blocks, times out, or fails with lock errors.
- The user requests to inspect, locate, plan, or safely terminate the process holding an `agy` session lock.
- You need to determine which `tmux` session, window, pane, or terminal is holding an active `agy` session.
- Lingering background helpers or child processes remain after an `agy` terminal or session exits.

---

## Tool Runtime

The skill provides an executable CLI helper located adjacent to this file:
`scripts/unlock.mjs`

Resolve its path before executing:
```bash
SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/scripts/unlock.mjs"
# Or global path:
SCRIPT="$HOME/.agents/skills/agy-session-unlock/scripts/unlock.mjs"
```

### Available Subcommands:
- `node "$SCRIPT" list [--json]`: List all currently locked agy sessions, owner PIDs, TTYs, semantic runner types, exact tmux targets, idle time, and safety status.
- `node "$SCRIPT" inspect <session-id> [--json]`: Deep inspection of a single session (process tree, ancestor chain, tmux coordinates, transcript log, idle duration).
- `node "$SCRIPT" plan <session-id> [--json]`: Formulate a structured, read-only unlock plan without signaling any process.
- `node "$SCRIPT" unlock <session-id> [--force] [--timeout <sec>] [--dry-run]`: Gracefully terminate the holding process, clean lingering children, and verify lock release.
- `node "$SCRIPT" clean-orphans [--dry-run] [--json]`: Detect and clean up dangling agy/helper processes whose parents have died.

---

## Standard Operating Procedure

### Step 1: Read-Only Diagnosis & Inspection

Never terminate a process blindly without first inspecting what is holding the lock.

Run the inspection command:
```bash
node "$HOME/.agents/skills/agy-session-unlock/scripts/unlock.mjs" inspect <session-id>
```

Identify:
1. **Holding PID & TTY**: Which process holds the presence lock file (`~/.gemini/antigravity-cli/presence/<session-id>.lock`).
2. **Runner Type & Host Context**:
   - `TMUX_MANAGED`: Running inside a tmux pane. The tool reports the exact target (e.g. `skills:1.0`, `code-server:0.0`).
   - `SSH_STANDALONE (rootshell)`: Running via Tailscale SSH (`tsshd`) or standalone SSH.
   - `ANTIGRAVITY_IDE`: Managed by the Google Antigravity desktop IDE application.
   - `CLI_STANDALONE`: Running in a standard standalone interactive shell.
   - `BACKGROUND_DAEMON`: Detached daemon without TTY.
3. **Transcript Status & Idle Duration**:
   - Inspects `~/.gemini/antigravity-cli/brain/<session-id>/.system_generated/logs/transcript.jsonl`.
   - Checks the latest step type and turn status (`DONE`, `RUNNING`, `ERROR`).
   - Calculates how long the session has been idle.

---

### Step 2: Safety Assessment & Confirmation Gate

Evaluate the `Safety Status` reported by `inspect`:

- **`SAFE_IDLE`**:
  - The last event finished with status `DONE` or `PLANNER_RESPONSE` and the session has been idle for $\ge 2$ minutes.
  - All transcripts and SQLite transactions are safely flushed.
  - Safe for automated graceful unlock.
- **`IN_FLIGHT`**:
  - The process was updated recently (< 2 minutes) or a turn appears in progress.
  - **Confirmation Gate**: Stop and present the plan to the user. Do NOT kill unless the user explicitly confirms or passes `--force`.
- **`IDE_SUPERVISED`**:
  - The holding process is managed by the Antigravity Desktop / IDE application.
  - Terminating it directly may abruptly close workspace editor tabs.
  - **Required Action**: Ask the user to close the corresponding workspace tab in the IDE, or request explicit confirmation before signaling.
- **`UNKNOWN_STATE` (Fail-Closed)**:
  - Observation failed (e.g. `ps` permission denied, transcript log corrupted or unreadable, tool execution failure).
  - **Strict Gate**: Termination is strictly prohibited. `--force` CANNOT override `UNKNOWN_STATE`. Resolve host permissions or restore transcript log before retrying.

---

### Step 3: Present Plan (Read-Only)

If the user requested to "plan first" or if confirmation is required:
```bash
node "$HOME/.agents/skills/agy-session-unlock/scripts/unlock.mjs" plan <session-id>
```

Present:
- Target PID, command, and terminal TTY.
- Tmux session/window/pane target (if running in tmux).
- Safety status and reasoning.
- Proposed step-by-step signals and cleanup actions.

---

### Step 4: Graceful Termination & Lock Release

Execute the unlock:
```bash
node "$HOME/.agents/skills/agy-session-unlock/scripts/unlock.mjs" unlock <session-id>
```

The script executes the safe escalation ladder:
1. **Pre-signal Identity Verification**: Re-queries `lsof` and verifies that the process PID, start time (`lstart`), and binary path still match the target. Any drift halts the operation immediately.
2. **Fail-Closed Gate**: If state is `UNKNOWN_STATE`, aborts immediately with non-zero exit code (ignoring `--force`).
3. Sends `SIGTERM` (signal 15) to allow `agy` to cleanly flush SQLite transactions and release the file descriptor.
4. Waits a bounded grace period (`--timeout <sec>`, default 3s) for orderly shutdown, verifying process table and filtering zombies.
5. Re-verifies child process identities before sending cleanup `SIGTERM`.
6. If the verified target process is unresponsive and `--force` was passed, escalates to `SIGKILL` (re-verifying start time first).
7. Verifies via `lsof` that the presence lock is completely released. If still held, exits with code 1.

---

### Step 5: Post-Unlock Verification & Resumption

Once unlocked, resume the conversation cleanly:
```bash
agy --conversation <session-id>
```
Or in print mode:
```bash
agy --conversation <session-id> -p "<your next prompt>"
```

---

## Maintenance: Orphan Process Cleanup

When terminals or SSH sessions disconnect abruptly, helper processes can get orphaned.
To check and clean them:

```bash
# Check without killing
node "$HOME/.agents/skills/agy-session-unlock/scripts/unlock.mjs" clean-orphans --dry-run

# Clean up
node "$HOME/.agents/skills/agy-session-unlock/scripts/unlock.mjs" clean-orphans
```
