---
name: agent-session-unlock
description: >-
  Inspect, plan, and safely unlock locked AI agent sessions (Google Antigravity and OpenAI Codex) on macOS.
  Features first-class tmux topology discovery, multi-agent runner classification,
  anti-PID-reuse verification, and safe fail-closed signal escalation.
---

# Agent Session Unlock

This skill provides a unified, safe procedure to inspect, locate, diagnose, and unlock Google Antigravity (`agy`) and OpenAI Codex CLI/GUI sessions on macOS. It accurately identifies host runtime topology (exact `tmux` pane/window coordinates, standalone TTYs, Tailscale/SSH rootshells, ChatGPT.app, or Antigravity IDE), evaluates in-flight execution safety, cleanly terminates holding processes via graceful signal escalation, cleans up child helpers, and verifies lock release.

## When to Use This Skill

Activate this skill whenever:
- A user reports a locked `codex` or `agy` session ("thread ... already has an active writer", "conversation is locked", turn timeout).
- Resuming a conversation via `codex resume <id>` or `agy --conversation <id>` blocks or fails.
- The user requests to inspect, locate, plan, or safely terminate the process holding a session lock.
- You need to determine which `tmux` session, window, pane, or terminal is holding an active agent session.
- Lingering background helpers (`codex-code-mode-host`, `@playwright/mcp`, `cua-repl`, `antigravity_helper`) remain after a session closes.

---

## Tool Runtime

The skill provides an executable CLI helper located adjacent to this file:
`scripts/unlock.mjs`

Resolve its path before executing:
```bash
SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/scripts/unlock.mjs"
# Or global path:
SCRIPT="$HOME/.agents/skills/agent-session-unlock/scripts/unlock.mjs"
```

### Available Subcommands:
- `node "$SCRIPT" list [--agent <codex|agy|all>] [--json]`: List all currently locked sessions across platforms with owner PIDs, tmux coordinates, idle duration, and safety status.
- `node "$SCRIPT" inspect <session-id> [--agent <codex|agy>] [--json]`: Deep inspection of a session (auto platform detection, process tree, tmux window, session log, and resume hint).
- `node "$SCRIPT" plan <session-id> [--json]`: Formulate a structured, read-only unlock plan without signaling any process.
- `node "$SCRIPT" unlock <session-id> [--force] [--timeout <sec>] [--dry-run]`: Gracefully terminate the holding process, clean lingering children, and verify lock release.
- `node "$SCRIPT" clean-orphans [--dry-run] [--json]`: Detect and clean up dangling helper processes whose parents have died (`ESRCH`).

---

## Standard Operating Procedure

### Step 1: Read-Only Diagnosis & Inspection

Never terminate a process blindly without first inspecting what is holding the lock.

Run the inspection command:
```bash
node "$HOME/.agents/skills/agent-session-unlock/scripts/unlock.mjs" inspect <session-id>
```

Identify:
1. **Platform**: Auto-detected as `[CODEX]` or `[AGY]`.
2. **Holding PID & TTY**: Which process holds the lock file and on which terminal.
3. **Runner Type & Host Context**:
   - `TMUX_MANAGED`: Running inside a tmux pane. Reports the exact target (e.g. `okx:0.0`, `browser:0.0`).
   - `CHATGPT_GUI`: Managed by `/Applications/ChatGPT.app` worker.
   - `ANTIGRAVITY_IDE`: Managed by Google Antigravity desktop IDE application.
   - `SSH_STANDALONE (rootshell)`: Running via Tailscale SSH (`tsshd`) or standalone SSH.
   - `CLI_STANDALONE`: Running in a standalone interactive shell.
   - `BACKGROUND_DAEMON`: Detached daemon without TTY.
4. **Session Log & Idle Duration**:
   - Inspects rollout JSONL (Codex) or transcript JSONL (AGY).
   - Reports latest event, status (`DONE`, `IN_PROGRESS`), and exact idle time.

---

### Step 2: Safety Assessment & Confirmation Gate

Evaluate the `Safety Status` reported by `inspect`:

- **`SAFE_IDLE`**:
  - The last event was terminal (`DONE`, `task_complete`, `item_completed`) and the session has been idle for $\ge 2$ minutes.
  - Safe for automated graceful unlock.
- **`IN_FLIGHT`**:
  - The process was updated recently (< 2 minutes) or a turn appears in progress.
  - **Confirmation Gate**: Stop and present the plan to the user. Do NOT kill unless the user explicitly confirms or passes `--force`.
- **`GUI_SUPERVISED`**:
  - The process is managed by `ChatGPT.app` or `Antigravity IDE`.
  - Terminating the worker alone will cause immediate respawn or disrupt the GUI.
  - **Required Action**: Ask the user to close the corresponding workspace tab/window in the app, or confirm termination with `--force`.
- **`UNKNOWN_STATE` (Fail-Closed)**:
  - Observation failed (e.g. `ps` permission denied, session log corrupted or unreadable, tool execution error).
  - **Strict Gate**: Termination is strictly prohibited. `--force` CANNOT override `UNKNOWN_STATE`.

---

### Step 3: Present Plan (Read-Only)

If the user requested to "plan first" or if confirmation is required:
```bash
node "$HOME/.agents/skills/agent-session-unlock/scripts/unlock.mjs" plan <session-id>
```

Present:
- Target PID, command, and terminal TTY.
- Tmux session/window/pane target.
- Safety status and reasoning.
- Proposed step-by-step signals and cleanup actions.

---

### Step 4: Graceful Termination & Lock Release

Execute the unlock:
```bash
node "$HOME/.agents/skills/agent-session-unlock/scripts/unlock.mjs" unlock <session-id>
```

The script executes the safe escalation ladder:
1. **Pre-signal Identity Verification**: Re-queries `lsof` and verifies that the process PID, start time (`lstart`), and binary path still match the target. Any drift halts the operation immediately.
2. **Fail-Closed Gate**: If state is `UNKNOWN_STATE`, aborts immediately with non-zero exit code (ignoring `--force`).
3. Sends `SIGTERM` (signal 15) to allow clean database WAL checkpointing and lock release.
4. Waits a bounded grace period (`--timeout <sec>`, default 3s) for orderly shutdown, verifying process table and filtering zombies.
5. Snapshots each child's PID, start time, command, and parent PID before signaling the holder, then re-verifies identity and ownership before cleanup `SIGTERM`. Skips and warns on missing, changed, unobservable, or zombie children, even with `--force`. Allows reparenting to init (PID 1) only for an unchanged child whose original parent is proven dead (`ESRCH`).
6. If the verified target process is unresponsive and `--force` was passed, escalates to `SIGKILL` (re-verifying start time first).
7. Verifies via `lsof` that the lock is completely released. If still held, exits with code 1.

---

### Step 5: Post-Unlock Verification & Resumption

Once unlocked, resume the session cleanly:
- For Codex: `codex resume <session-id>`
- For AGY: `agy --conversation <session-id>`
