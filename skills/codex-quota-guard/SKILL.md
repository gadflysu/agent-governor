---
name: codex-quota-guard
description: "Protect Codex work from quota exhaustion by applying an explicit remaining-quota or per-window usage boundary, bounded completion rules, and reset-aware resumption."
---

# Codex Quota Guard

Use this skill when work may outlive the current quota window or when the user asks for a quota boundary. Read `references/behavior-contract.md` before applying a non-default threshold, coordinating already-running agent tasks, or waiting for reset.

## Request the required local permission

Quota observation launches `codex app-server --stdio`. The account query is read-only, but App Server must initialize its local SQLite runtime under `$CODEX_HOME` or `~/.codex`. When a managed sandbox does not make that Codex-owned state directory writable, submit the exact quota-guard runtime command through the host's sandbox-escalation mechanism from the first observation. Give the reviewer this bounded reason, adapted only for the resolved runtime path:

> Allow this exact local quota-guard command outside the sandbox. It starts Codex App Server for a read-only rate-limit query, and App Server must initialize its SQLite runtime under the Codex-owned state directory.

Keep the command literal and canonical; never request a broad `node` or shell prefix approval. If a sandboxed observation returns `APP_SERVER_PERMISSION_REQUIRED`, make exactly one host-level escalated retry of the same command. Use only the retry's fresh result. If review denies escalation or that retry fails, remain blocked and report the diagnostic. Do not enter `wait`, reset-based sleep, or another sandbox retry for this diagnostic; only the host can grant the required permission.

## Execute the runtime

Before activation, resolve `scripts/quota-guard.mjs` adjacent to this `SKILL.md` to a canonical absolute path. From the plugin root, resolve it with:

```sh
RUNTIME="$(node -e 'const fs=require("node:fs"), path=require("node:path"); process.stdout.write(fs.realpathSync(path.join(path.dirname(process.argv[1]), "scripts/quota-guard.mjs")))' skills/codex-quota-guard/SKILL.md)"
```

From the target skills directory after a skill-only copy, use `codex-quota-guard/SKILL.md` in that resolver instead. The host normally supplies `CODEX_SESSION_ID`, so activate once before a plugin hook is active:

```sh
node "$RUNTIME" activate
node "$RUNTIME" activate --stop-at-remaining 5
node "$RUNTIME" activate --allow-use 20
node "$RUNTIME" status
node "$RUNTIME" watch
node "$RUNTIME" wait
node "$RUNTIME" deactivate
```

For the command block, use the resolved `$RUNTIME` path. The first command uses the 3% default; choose only one override (`--stop-at-remaining 5` or `--allow-use 20`, which maps to an 80% stop line). Both accept 1 through 99 inclusive. If `CODEX_SESSION_ID` is unavailable, add `--identity <session-id>` to activation. The bare `status` and `wait` commands inherit the persisted activation policy; bare means no policy flags, not a pathless alias or PATH binary.

When plugin hooks are trusted and active, replace `$RUNTIME` with the printed path before issuing controls. Every `status`, `wait`, and `deactivate` command must be a literal `node "/canonical/absolute/path/to/quota-guard.mjs" <control>` command with no shell variable, relative path, extra flags, separators, or composition. Skill-only mode has no hook restriction and may use its own resolved adjacent runtime path. The command block above is therefore for activation before hook enforcement or for skill-only mode; do not submit its variable-form controls after a plugin hook is active.

### Keep reset waiting inside one tool invocation

The bare `wait` command is synchronous. Once its blocking tool invocation starts, the model must remain suspended until that invocation returns after the child process exits. No model polling, reasoning, dispatch, user response, or other model activity is permitted during the blocked interval.

When a host tool wraps a yielding command runner, the host adapter must consume every command continuation inside that same unresolved outer tool invocation. For Codex nested execution, an `exec_command` result containing `session_id` means the child is still running: loop on `write_stdin` for that exact session inside the original `functions.exec` program until the result contains an explicit `exit_code` and no `session_id`. Set the outer invocation's concrete `yield_time_ms` budget to cover the frozen reset interval, grace period, and bounded requery budget so it cannot yield a `cell_id` back to the model. Never print or return the inner session handle as completion, and never use `functions.wait` as a model-driven polling loop.

If the host cannot guarantee one non-yielding outer tool invocation for that full budget, do not start automatic reset waiting. Stop fail-closed and report that synchronous host waiting is unavailable. If either continuation handle disappears before an explicit child `exit_code`, treat the wait as interrupted, keep quota state blocked, and require a fresh read-only quota query before any later work.

## Run the guard

1. Observe quota through the available read-only account/app-server path. A blocking observation stops work immediately without confirmation. After suspension, a later turn or user continuation, waiter return, host/session recovery, or interrupted-session resumption, mark quota with the locale's unknown/revalidating state and make an active fresh read-only query the first operational action; treat older snapshots as audit history only. Before substantive work, retain a start snapshot; if a prior guarded completion snapshot exists, emit exactly one concise locale-adaptive gap line estimating expired unused primary five-hour capacity and showing the current primary remaining percentage and reported reset countdown, then proceed only from the fresh result. Keep the check local and redact credentials, account identifiers, raw protocol frames, and tokens from reports.
2. Apply the released default stop line of 3% remaining to every reported quota window. Use `--stop-at-remaining <percent>` to replace that line, or use per-window `--allow-use <percent>` to set the usable budget for each window. Both overrides accept only 1 through 99 inclusive; treat the two options as alternative policies and reject an ambiguous combination.
3. Check before dispatching new work and again at task or review boundaries. Poll while a long task is active when polling is available; a skill-only copy keeps boundary checks, polling, and reset-spanning waiting without hooks. Copy `scripts/quota-guard.mjs` with the skill so this baseline remains complete and plugin-root independent.
4. When the boundary is reached, stop new work and preserve the cause and the observed quota. If work is already split across agents, let only finite, explicitly bounded, independently completable tasks finish their current task; stop and resume all other work later. This boundary policy does not prescribe how ordinary work is organized.
5. If incomplete work needs a later quota window, use the bare `node "$RUNTIME" wait` command to inherit the activated policy, keep one reset-spanning local wait inside one non-yielding tool invocation, and recheck after reset. Keep the model fully suspended while waiting. Treat host, process, conversation, and runtime survival or automatic reactivation as unproven unless the current environment demonstrates them.
6. End normally as soon as the requested task is complete: take one fresh read-only completion snapshot, then run the bare `node "$RUNTIME" deactivate` command immediately and do not wait. After the ordinary completion and outstanding-task summary, append exactly one concise final locale-adaptive quota line for current-task observed account-level use, using localized ordinal labels and percentage-point (`pp`) fields as specified in the behavior contract; never let reporting keep a completed task alive. For long unattended work, a goal is recommended but optional; create one only when the user explicitly requests it.

Hooks can provide earlier detection when the host exposes compatible lifecycle events and permits the required trust or enablement. They require explicit persisted activation and remain optional; skill-only use has no hooks and relies on boundary checks, `watch`, and the same synchronous `wait`. The current official `PreToolUse` payload has no reliable subagent identity, so enforcement is cooperative: classify running tasks; if bounded, finite, independent tasks must finish, use the literal absolute-path `deactivate` control, do no supervisor work or new dispatch while waiting only for those tasks, stop unbounded tasks, then reactivate the same policy and enter the one waiter. If no such tasks must finish, wait immediately. With an active hook, keep controls literal and bare, without shell variables, relative paths, extra flags, separators, or composition. Follow the behavior contract for threshold parsing, unavailable quota, reset handling, single-winner state, and safe reporting.
