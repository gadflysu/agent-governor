# Agent Governor

> **A governance layer for coding agents** — applying operational discipline, semantic routing, explicit execution protocols, physical validation, and recoverable workflows to mature coding agents.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

Maintained from real engineering practice, Agent Governor offers an opinionated baseline for your coding agents. Use its user-level instructions as-is and follow upstream updates, or adapt them to your own workflow.

Agent Governor works through the instruction and extension mechanisms of existing coding agents such as Codex and Claude Code. `AGENTS.md` (or its platform equivalent) supplies persistent workflow and safety guidance. Skills package task-specific instructions, resources, and helper scripts for concrete checks and operations. Selected plugins add optional hooks for checks and blocking decisions at supported lifecycle events.

The host remains the agent runtime: it loads instructions, runs tools, and applies permission and hook decisions. Its instruction-following behavior, available tools, permissions, and enabled extensions determine how these additions take effect.

## Features

- **Supervised Mode by default** — the policy directs the agent to pause at destructive or irreversible actions and wait for your confirmation.
- **Clarify → Plan → Execute → Verify** pipeline for complex tasks, with a Circuit Breaker that directs autonomous loops to stop after 3 consecutive failures.
- **`docs/agent/` convention** — AI-generated tracking files (plans, statuses, summaries, and notes) stay out of your project root; implementation files follow the project's architecture.
- **Reusable skills** — root `skills/` entries support direct skill installation, while `.agents/plugins/marketplace.json` exposes optional Codex plugin bundles.

For a code change, `AGENTS.md` directs the agent to run the relevant checks and inspect their output before claiming success. If an experiment fails, it directs the agent to undo only that experiment's edits and preserve your existing work.

## Core Principles

The rules in `AGENTS.md` grow from day-to-day software engineering. Treat the file as a living field manual: turn failures into reusable guardrails, and retire rules when better agent capabilities make them redundant. These principles are working heuristics, revised with experience.

**Translate metaphors into operating rules.** Use state-machine and microkernel metaphors as writing heuristics: describe PLAN and EXECUTE through allowed actions and explicit transitions. Check the resulting rules against observed agent behavior.

**Never trust self-evaluation; embed physical gates.** Physical validation means running concrete checks — builds, tests, or linters — and inspecting their actual output before advancing. Require tool results as evidence for completion.

**Every prohibition must include an escape hatch.** Pair restrictions with actionable alternatives, such as requesting scoped approval or continuing independent read-only work while an action is blocked.

**Externalize state; rehydrate context.** Record plans, status, and decisions in `docs/agent/`. Read relevant records at task boundaries and keep them current so work can resume from explicit state.

**Separate policy from enforcement.** `AGENTS.md` expresses behavioral expectations. Enforce mandatory restrictions through host permissions, sandbox controls, CI, or supported hooks, within the scope those mechanisms cover.

Read the rules in [`AGENTS.md`](AGENTS.md?plain=1). [`PRINCIPLES.md`](PRINCIPLES.md) explains how to write and maintain that file; [Contributing](#contributing) covers upstream changes.

## Reusable skills and Codex plugins

Install a single skill without platform-specific plugin support:

```bash
npx skills add gadflysu/agent-governor --skill codex-quota-guard
```

For a local checkout, replace `gadflysu/agent-governor` with `.`. The canonical source is [`skills/codex-quota-guard/`](skills/codex-quota-guard/).

Codex users who want the plugin bundle, including optional hook integration, can add this repository as a marketplace and install the plugin:

```bash
codex plugin marketplace add gadflysu/agent-governor
codex plugin add codex-quota-guard@agent-governor
```

The plugin contains a generated mirror of the canonical skill because Codex requires plugin skills to remain inside the plugin archive. Repository verification rejects any drift between the two copies. Choose either skill-only or plugin installation for Codex to avoid surfacing duplicate skill definitions.

## Installation

`install.sh` deploys only `AGENTS.md` to supported agents' user-level instruction files. Install skills and plugins separately using the options above. Back up any existing config before overwriting.

```bash
git clone https://github.com/gadflysu/agent-governor.git
cd agent-governor
```

Preview the automated installation:

```bash
./install.sh --dry-run
```

Then run `./install.sh`. The dependency-free script supports macOS's system Bash 3.2, processes only platforms whose configuration directories already exist, backs up replaced files under `~/.agent_governor_backup`, and creates hard links by default. Use `./install.sh --symlink` to create symbolic links instead.

## Project-level overrides

Place project-specific context and rules in a repository's `AGENTS.md` (or platform equivalent), keeping your user-level instructions reusable across projects. [Codex combines global and project guidance, with later project instructions taking precedence where they conflict](https://learn.chatgpt.com/docs/agent-configuration/agents-md). Agent Governor's rules direct the agent to preserve `Safety` and report conflicts; enforce required restrictions through the controls described above.

## Contributing

For upstream changes to governance rules in `AGENTS.md`, follow the writing principles in [`PRINCIPLES.md`](PRINCIPLES.md):

- Keep deployed rules applicable across projects; place repository-specific authoring guidance in this README.
- Write imperative, actionable rules and pair prohibitions with an allowed alternative.
- Merge overlapping rules, preserve scope qualifiers and safety gates, and keep `AGENTS.md` under 120 lines.
- Keep routing, safety, workflow, and toolchain responsibilities separate; distinguish behavioral policy from runtime enforcement.
- Verify the scoped diff, line budget, and relevant checks with tools; report the observed results.

These rules evolve with engineering practice. PRs that improve the reliability and recoverability of agent workflows are welcome. Keep project-specific business logic and personal styling preferences in your own configuration.

Keep the governance pure.

## License

MIT
