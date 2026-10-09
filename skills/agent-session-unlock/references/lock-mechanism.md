# Codex Lock Mechanism Deep Dive

This reference document explains the internal architecture of session locking in OpenAI Codex CLI and ChatGPT.app on macOS.

---

## 1. The Lock File Architecture

Whenever an active session writer is initiated (e.g. `codex resume <session-id>`, `codex`, or an internal ChatGPT worker), Codex creates an advisory lock file in:

```text
~/.codex/thread-writer-locks/<session-id>.lock
```

### Key Technical Details:
- **File size**: 0 bytes (empty regular file).
- **Lock type**: BSD advisory lock (`flock(fd, LOCK_EX | LOCK_NB)`).
- **Inode persistence**: The lock file remains on disk even after the lock is released. A 0-byte file existing in `thread-writer-locks/` does **not** necessarily mean the session is locked; only when an active process holds an open file descriptor (`u` or `w`) on that inode is the session locked.
- **Authoritative check**: Always use `lsof` to determine if a lock file has an active holder:
  ```bash
  lsof -F pcfn ~/.codex/thread-writer-locks/<session-id>.lock
  ```

---

## 2. Rollout Storage & State

Session interactions are recorded as newline-delimited JSON (JSONL) in:

```text
~/.codex/sessions/YYYY/MM/DD/rollout-YYYY-MM-DDTHH-MM-SS-<session-id>.jsonl
```

### Event Types:
- `task_complete`: The model finished responding and turned control back to the user.
- `item_completed`: A message or tool call execution completed.
- `token_usage_record` / `token_count`: Token count metadata flushed to disk.
- `turn_aborted`: The user or runtime aborted the current turn.

When the last event is `task_complete` or `item_completed`, the session is considered **idle**. No write transactions are currently open on the rollout file.

---

## 3. SQLite Databases & WAL Integrity

Codex uses multiple SQLite databases under `~/.codex/`:
- `logs_2.sqlite` / `logs_2.sqlite-wal`
- `queue_1.sqlite` / `queue_1.sqlite-wal`
- `thread_history_1.sqlite` / `thread_history_1.sqlite-wal`
- `state_5.sqlite` / `state_5.sqlite-wal`

### Why `kill -9` (`SIGKILL`) is Hazardous:
When a process writes to SQLite in WAL (Write-Ahead Logging) mode, uncommitted frames remain in the `-wal` and `-shm` files. A sudden `SIGKILL` prevents SQLite from running its checkpoint routine and clean shutdown handlers, which can leave corrupted WAL indices that require recovery on subsequent launches.

Therefore, **always issue `SIGTERM` first** to allow Node.js and Codex to invoke process exit hooks, flush pending WAL buffers, and close open file descriptors cleanly.
