# Codex Quota Guard

Codex Quota Guard is a dependency-free Codex plugin and skill for applying a safe quota boundary around long or unattended work. The released default stops new work at 3% remaining. Users can replace it with `--stop-at-remaining <percent>` or choose a per-window allowance with `--allow-use <percent>`.

The portable baseline uses read-only quota checks, task-boundary checks, polling when available, and one reset-spanning wait. Hooks and app-server lifecycle events are optional early-detection enhancements. They are never prerequisites for the skill's contract.

## Operate the guard

Quota observation starts `codex app-server --stdio`. Although the account query is read-only, App Server initializes local SQLite state under the Codex-owned state directory. If a managed sandbox cannot write `$CODEX_HOME` or `~/.codex`, run the exact literal quota-guard command through the host's sandbox-escalation mechanism from the first observation. State both the read-only rate-limit intent and the required local SQLite initialization in the review reason; do not request a broad `node` or shell prefix approval. A returned `APP_SERVER_PERMISSION_REQUIRED` permits one escalated retry of the same command, never quota-reset waiting or repeated sandbox retries. See the behavior contract for the denial and redaction rules.

Run from the plugin root or the target skills directory after a skill-only copy. Before activation, resolve the runtime adjacent to this skill's `SKILL.md` to a canonical absolute path. From the plugin root, use:

```sh
RUNTIME="$(node -e 'const fs=require("node:fs"), path=require("node:path"); process.stdout.write(fs.realpathSync(path.join(path.dirname(process.argv[1]), "scripts/quota-guard.mjs")))' skills/codex-quota-guard/SKILL.md)"
```

From the target skills directory after a skill-only copy, resolve the same adjacent runtime with:

```sh
RUNTIME="$(node -e 'const fs=require("node:fs"), path=require("node:path"); process.stdout.write(fs.realpathSync(path.join(path.dirname(process.argv[1]), "scripts/quota-guard.mjs")))' codex-quota-guard/SKILL.md)"
```

The Codex host supplies `CODEX_SESSION_ID`; use that persisted identity for activation and for skill-only commands. The variable form below is for activation before a plugin hook is active, or for skill-only mode.

```sh
# Activate the released 3% default.
node "$RUNTIME" activate

# Activate an override (choose one policy).
node "$RUNTIME" activate --stop-at-remaining 5
node "$RUNTIME" activate --allow-use 20  # equivalent stop line: 80% remaining

# Skill-only status and watch; a plugin hook uses the literal forms below.
node "$RUNTIME" status
node "$RUNTIME" watch

# Skill-only wait; no threshold flag means inherit activation.
node "$RUNTIME" wait

# Skill-only completion control.
node "$RUNTIME" deactivate
```

`--stop-at-remaining` and `--allow-use` accept integer values from 1 through 99 only. If the host does not provide `CODEX_SESSION_ID`, pass `--identity <session-id>` to `activate`; keep later control commands bare so the persisted policy is inherited.

When plugin hooks are trusted and active, `$RUNTIME` is only a pre-activation convenience. Replace it with the printed canonical absolute path before issuing every `status`, `wait`, or `deactivate` control. Submit literal commands of this form, with no shell variable, relative path, extra flags, separators, or composition:

```sh
node "/absolute/path/to/skills/codex-quota-guard/scripts/quota-guard.mjs" status
node "/absolute/path/to/skills/codex-quota-guard/scripts/quota-guard.mjs" wait
node "/absolute/path/to/skills/codex-quota-guard/scripts/quota-guard.mjs" deactivate
```

Replace the example path with the value printed by the resolver; the placeholder is not a command to submit. Here, “bare” means no policy flags, not a pathless alias or PATH binary. Skill-only mode has no hook restriction and can continue using its own resolved adjacent runtime path.

## Install as a plugin

Add the Agent Governor repository as a Codex marketplace, then install the plugin:

```sh
codex plugin marketplace add gadflysu/agent-governor
codex plugin add codex-quota-guard@agent-governor
```

The repository marketplace is `.agents/plugins/marketplace.json`. The plugin manifest is `.codex-plugin/plugin.json`, and it exposes `skills/codex-quota-guard/`. Plugin hooks require compatible host support, explicit persisted activation through `activate`, and whatever trust or enablement the host demands. Installation does not grant sandbox escalation; the skill requests that permission with a bounded justification when App Server needs its local SQLite state. Start a new Codex thread after installing or updating the plugin so the host can pick up the new bundle.

## Install the skill only

Install the canonical root skill from Agent Governor without the Codex plugin adapter:

```sh
npx skills add gadflysu/agent-governor --skill codex-quota-guard
```

For a local Agent Governor checkout, replace the repository name with its path. Skill-only mode has no hooks and relies on status checks, `watch`, and the same synchronous `wait` command. Do not install both the skill-only and plugin copies into the same Codex environment.

## Operating rules

- Check before new work and at task or review boundaries; preserve safe diagnostic codes and never print credentials or raw protocol data.
- A blocking observation stops work immediately without confirmation. Let only already-running, finite, explicitly bounded, independently completable agent tasks finish their current task; resume all other work later.
- No quota observation remains current across suspension/resumption. On any later turn or user continuation, waiter return, host/session recovery, or interrupted-session resumption, mark quota with the locale's unknown/revalidating state and make a fresh read-only quota query the first operational action; use old snapshots only as audit history, resume only from the fresh result, and remain blocked with bounded local retry if it fails.
- Finish normally as soon as the requested task is complete. Do not wait after completion.
- On a later invocation with a prior guarded completion snapshot, emit exactly one localized start-time gap line after the new start snapshot and before substantive work for estimated expired unused PRIMARY five-hour capacity; localize prefixes, labels, prose, time units, ordinal labels, and the unknown/revalidating wording to the current conversation/request language, keep only `5h`, `%`, `pp`, `~`, and `>=` language-neutral, state the no-other-account-use assumption, and append the fresh current PRIMARY remaining `%` plus reported reset countdown on that same line. Omit weekly quota from the gap estimate and use the locale's unknown label or `>=` when its evidence is incomplete. After the ordinary completion/outstanding-task summary, append exactly one localized terminal quota line for current-task observed account-level use using localized short-window ordinal labels, `pp` units, total short-window use, and weekly observed use grouped by reset identity. English `Quota gap:`, `Quota:`, `W1/W2`, `weekly`, and `unknown` are examples only; Chinese labels may use `额度空窗：`, `额度：`, `窗口1/窗口2`, `周额度`, and `未知`. Never attribute account usage exclusively to the task or keep completed work alive for reporting. See the behavior contract for the canonical field orders.
- A goal is recommended for long unattended work but optional; create one only after the user explicitly requests it.
- A local wait and fresh query do not prove host/process survival or automatic runtime reactivation.
- The current official `PreToolUse` hook payload has no reliable subagent identity, so hook enforcement is cooperative. At a boundary, classify running tasks; if bounded, finite, independent tasks must finish, use the literal absolute-path `deactivate` control, do no supervisor work or new dispatch while waiting only for those tasks, stop unbounded tasks, then reactivate the same policy and enter the one waiter. If no such tasks must finish, wait immediately.

See [`skills/codex-quota-guard/SKILL.md`](skills/codex-quota-guard/SKILL.md) and [`skills/codex-quota-guard/references/behavior-contract.md`](skills/codex-quota-guard/references/behavior-contract.md) for the full contract.

## Development and verification

In the Agent Governor source repository, edit only the canonical root `skills/codex-quota-guard/` directory. Synchronize and verify the committed plugin distribution mirror before running the plugin tests:

```sh
node scripts/sync-codex-quota-guard-plugin.mjs
node scripts/verify-codex-quota-guard-sync.mjs
cd plugins/codex-quota-guard
npm test
```

The sync command never deletes stale mirror-only paths; it reports them for explicit cleanup. The canonical validators may require a Python environment that provides PyYAML; installing that tooling is separate from the plugin's runtime dependencies.

## License

MIT. See [`LICENSE`](LICENSE).
