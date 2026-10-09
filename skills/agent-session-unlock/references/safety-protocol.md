# Safety Protocol & Process Hierarchy

This reference defines the safety standards, signal escalation ladder, runner classification, and child process cleanup protocols for unlocking Codex sessions.

---

## 1. Signal Escalation Ladder

Never rush to `SIGKILL`. All process termination must strictly follow this phased protocol:

```text
[Step 1: Inspect] --> [Step 2: SIGTERM] --> [Step 3: Wait 3s] --> [Step 4: Audit Children] --> [Step 5: SIGKILL (Fallback Only)]
```

1. **`SIGTERM` (Signal 15)**:
   - Notifies the Node.js / Rust runtime to begin graceful shutdown.
   - Triggers `process.on('SIGTERM')` cleanup hooks.
   - Flushes SQLite databases (`logs_2.sqlite`, `queue_1.sqlite`).
   - Closes open file descriptors, releasing the advisory `flock` on `.lock`.
   - Sends termination signals or closes `stdin` to child MCP hosts.
2. **Grace Period Wait (3 seconds)**:
   - Poll `kill -0 <pid>` in 300ms intervals.
   - Most CLI sessions exit in < 1 second.
3. **Child Process Teardown**:
   - If child processes linger (see section 3), issue `SIGTERM` directly to each child PID.
4. **`SIGKILL` (Signal 9 - Fallback Only)**:
   - Used **only** if the process remains alive after the grace period and the user provided `--force`.
   - Never used as the first line of defense.

---

## 2. Runner Classification & Handling

### Type A: `CLI_STANDALONE` (Homebrew / npm Wrapper)
- **Path**: `/opt/homebrew/bin/codex`, `/opt/homebrew/Caskroom/codex/.../bin/codex`, `npm exec @openai/codex resume`
- **Process Ancestry**: `Terminal / Kitty / tmux -> zsh -> npm exec -> codex`
- **Action**: Safe to send `SIGTERM` directly to the `codex` PID. The parent npm wrapper and shell will cleanly return to the command prompt.

### Type B: `CHATGPT_GUI` (ChatGPT.app Desktop Worker)
- **Path**: `/Applications/ChatGPT.app/Contents/Resources/codex`
- **Supervisor**: `/Applications/ChatGPT.app/Contents/MacOS/ChatGPT`
- **Behavior**: The supervisor app actively monitors worker processes. If an agent terminates worker PID $X$, the supervisor detects worker death and spawns worker PID $Y$ within 500ms, which immediately reopens and locks the session.
- **Action**: Do **NOT** repeatedly kill individual workers. Inform the user to close the corresponding thread/window in `ChatGPT.app`, or obtain explicit user confirmation before signaling the `ChatGPT.app` main process.

---

## 3. Child Process Ecosystem (MCP & Helpers)

When Codex runs tools and plugins, it spawns several background child processes:
1. **`codex-code-mode-host`**: Code execution sandbox and mode switcher.
2. **`@playwright/mcp`**: Playwright browser automation MCP server.
3. **`node_repl`**: CUA Node REPL environment (`/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl`).

### Orphan Prevention:
If the main Codex process dies unexpectedly or is killed with `SIGKILL`, these child processes are reparented to `launchd` (PID 1) and remain running in the background, consuming RAM and file handles.

The `clean-orphans` command scans the process table for any process matching these commands whose `ppid == 1` or whose parent is not a live `codex` process, and terminates them gracefully.
