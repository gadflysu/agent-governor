# Agent Governor

> **A governance layer for coding agents** — applying operational discipline, semantic routing, explicit execution protocols, physical validation, and recoverable workflows to mature coding agents.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

Agent Governor defines behavioral rules for stopping failed execution loops and recovering from errors. Enforce hard limits with runtime permissions and approval controls.

Stop treating your LLM as a chatbot. Start managing it like a volatile microkernel process.

Agent Governor does not reinvent the wheel with another agent framework or shell-based orchestration runtime. Claude Code and Codex already provide the tools and execution loop; this project supplies governing policy through `AGENTS.md` and reusable capabilities through `skills/`. `install.sh` only deploys `AGENTS.md`.

## Core Principles

Every rule in `AGENTS.md` is a lesson learned from a real case in day-to-day software engineering—not an abstract prompt-engineering exercise. This is a living field manual: encode failures once, turn them into reusable guardrails, and retire rules when better agent capabilities make them redundant.

**Metaphor is a behavioral prior, not rhetoric.** The metaphors embedded in a prompt activate corresponding cognitive biases in the LLM. "Role-Based" framing (Planner, Executor) triggers anthropomorphic role-play, causing the agent to *perform a character* rather than follow a stage boundary. Replace it with **Pipeline Sandboxing** — treat orchestration as stateless stage transitions with explicit I/O fences. The agent does not *play* a planner; it *is in* the PLAN phase. When the boundary must be enforced, pair the prompt with platform permissions that constrain what the agent can read and write.

**Never trust self-evaluation; embed physical gates.** An LLM that says "tests passed" has not necessarily run the tests. Require the agent to trigger external truth metrics — compiling, testing, linting — and *observe the output* before advancing. Verification lives in tool output, not in the agent's assertion.

**Every prohibition must include an escape hatch.** A "never do X" without an alternative creates a deadlock — the agent reaches a goal that requires X and has nowhere to go. Pair every prohibition with an actionable alternative: "Never do X. Instead, do Y." Constructive Prohibition closes the loop instead of breaking it.

**Externalize state; never trust conversation memory.** Context degrades over long sessions. Establish a Type-first file taxonomy (`plan-*`, `status-*`, `notes-*`) and mandate a "rehydrate context" step at the start of each task — require the agent to read its state from disk, not from its degraded recollection of earlier messages.

**Separate policy from enforcement.** Agent Governor tells the agent to preserve global safety baselines and report conflicting local rules while allowing project preferences to override defaults. This is a behavioral contract, not an immutable security boundary: [Codex, for example, gives later project instructions precedence over earlier global guidance](https://learn.chatgpt.com/docs/agent-configuration/agents-md). Enforce non-negotiable restrictions with higher-priority platform policy, sandbox permissions, and approval controls.

## Features

- **Supervised Mode by default** — the policy directs the agent to pause at destructive or irreversible actions and wait for your confirmation.
- **Clarify → Plan → Execute → Verify** pipeline for complex tasks, with a Circuit Breaker that directs autonomous loops to stop after 3 consecutive failures.
- **`docs/agent/` convention** — AI-generated tracking files (plans, statuses, summaries, and notes) stay out of your project root; implementation files follow the project's architecture.
- **Reusable skills** — root `skills/` entries support direct skill installation, while `.agents/plugins/marketplace.json` exposes optional Codex plugin bundles.

[`AGENTS.md`](AGENTS.md?plain=1) is the cross-project governance policy deployed by `install.sh`. [`PRINCIPLES.md`](PRINCIPLES.md) explains how to write and maintain `AGENTS.md`; it is not deployed by the installer. See [Contributing](#contributing) for guidance on changing governance rules.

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

The plugin contains a generated mirror of the canonical skill because Codex requires plugin skills to remain inside the plugin archive. Repository verification rejects any drift between the two copies. Choose either skill-only or plugin installation for Codex to avoid surfacing duplicate skill definitions. The root `install.sh` remains limited to `AGENTS.md` deployment.

## Installation

Back up any existing config before overwriting.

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

Place an `AGENTS.md` (or platform equivalent) at project root for project-specific rules. On platforms such as Codex, project guidance can override earlier global guidance. Agent Governor instructs the model to preserve `Safety` and report conflicts, but configuration text alone cannot enforce that policy; use platform security controls for non-negotiable restrictions.

## Contributing

When changing governance rules in `AGENTS.md`, follow the writing principles in [`PRINCIPLES.md`](PRINCIPLES.md):

- Keep deployed rules applicable across projects; place repository-specific authoring guidance in this README.
- Write imperative, actionable rules and pair prohibitions with an allowed alternative.
- Merge overlapping rules, preserve scope qualifiers and safety gates, and keep `AGENTS.md` under 120 lines.
- Keep routing, safety, workflow, and toolchain responsibilities separate; distinguish behavioral policy from runtime enforcement.
- Verify the scoped diff, line budget, and relevant checks with tools; report the observed results.

This framework is a living document. PRs that improve structural rigidity and fault-tolerance of agent workflows are welcome. PRs that introduce project-specific business logic or opinionated styling choices are not.

Keep the governance pure.

## License

MIT
