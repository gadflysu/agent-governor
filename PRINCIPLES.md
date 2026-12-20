# Agent Governance Principles: Governing the LLM as a Fault-Tolerant Node

This document explains how to author this repository's user-level, global `AGENTS.md`: a cross-project governance policy for a Large Language Model (LLM) treated as a volatile, high-compute distributed node. It uses fault-tolerant node and privileged microkernel metaphors to structure behavioral policy, not to claim platform-level enforcement.

## 1. Instruction Fidelity (Maximizing Execution Consistency)

- **Imperative-First (Action-Driven):** Reject static noun labels or descriptive adjectives. Structure every guideline to initiate with a strong imperative verb (`Treat`, `Confine`, `Prefer`, `Never`), transforming prompts into executable machine instructions.
- **Anchored Imperatives (Key-Value Prompting):** Prefix imperative commands with a bolded noun phrase acting as a semantic anchor (e.g., `**Ground Truth**: Verify against...`). This provides the LLM with a high-dimensional index key for its attention mechanism without sacrificing actionability.
- **Actionable Alternatives (Constructive Prohibition):** When forbidding a behavior, never leave the agent in a deadlock. Always engineer an immediate escape hatch (e.g., "Never do X... Instead, STOP and WAIT").
- **High Information Density:** Deduplicate logic and strip away rhetorical fluff. **Reserve your context window exclusively for enforcing operational discipline, state machine rules, and safety boundaries.** Do not waste tokens teaching basic syntax.
- **Self-Constraining Configuration (Size Discipline):** Establish a hard line budget for your configuration file. **Compress existing rules before adding new ones** — merge related directives, eliminate overlapping protections, and prefer density over coverage. Stale rules dilute the authority of active ones.

## 2. Orthogonality & Boundaries (Architectural Decoupling)

- **XML Shell + Markdown Core:** Leverage the LLM's inherent training bias toward XML. Structure the global `AGENTS.md` with root tags (e.g., `<workflow>`, `<safety>`) to create high-salience cognitive boundaries. Use Markdown lists (`-`) within tags for sequential readability.
- **Strict Separation of Concerns:** Fiercely guard tag responsibilities. Never pollute the core `<workflow>` state machine with one-off tool preferences or environment configurations. Ensure auxiliary blocks (e.g., `<toolchain>`) remain completely orthogonal to execution logic.
- **Global vs. Local Decoupling:** Reserve the global configuration file for meta-rules, safety baselines, execution protocols, and universal project conventions intended to standardize behavior across all projects (e.g., file taxonomies, agent memory layouts). Delegate project-specific context (business logic, concrete architecture) to local files via a file routing mechanism.
- **Capability-Based Semantic Routing:** Align related instructions through consistent, natural capability terminology to aid discovery of applicable extensions without binding workflows to their availability. Keep workflows usable when optional capabilities are unavailable; provide safe fallbacks or explicitly declare genuine prerequisites. Treat semantic cues as guidance, not guaranteed activation or authorization.
- **Conflict Doctrine (Constitutional Policy):** In the global `AGENTS.md`, explicitly declare which directives project-level files may override and which safety directives the agent must preserve. Require the agent to report conflicts instead of silently weakening the safer rule. Use "constitutional" and "immutable" as behavior-directing language, never as a claim that the file changes platform instruction precedence.
- **Stage-Aware Permissions (Pipeline Sandboxing):** Discard anthropomorphic "Role-Playing" (e.g., Planner vs. Coder). Treat agent orchestration purely as pipeline stages. Write explicit allowed and forbidden I/O operations for each stage. *Example: "During the PLAN phase, git write operations are strictly forbidden; during the EXECUTE phase, treat `plan-*.md` as a read-only supreme directive."*

## 3. State Machine Mindset (Combating Context Rot)

- **Intent-Based Routing & Explicit Acknowledgment:** Leverage the LLM's reasoning to classify tasks (e.g., Trivial vs. Complex). To prevent state blurring, explicitly define the criteria for each pipeline and mandate that the agent **explicitly announces its inferred path** before taking action.
- **Safe Defaults & Explicit Escalation:** Establish a strict safe default mode (e.g., `Supervised/Interactive`) in your prompt. Require explicit criteria to escalate to `Autonomous` execution, preventing the agent from blindly escalating based on conversational "tone."
- **Externalized Memory (Context Rehydration):** Establish a Type-first file taxonomy (`plan-*`, `status-*`) to combat context degradation. Mandate a "Rehydrate context" step that directs the agent to read its state from disk rather than relying on conversation history.
- **End-to-End Ownership:** When autonomous modes are activated, configure the agent to close the loop. Use explicit language to require self-recovery from blockers, preventing premature handoffs.

## 4. Execution Discipline & Validation

- **Tool-Backed Verification:** Do not rely on the LLM's self-evaluation. Require the agent to run external checks (e.g., compiling, testing, or linting), observe their output, and treat that evidence as the gate for advancing to the next state.
- **The Circuit Breaker Protocol:** Define explicit termination conditions to prevent infinite loops. Establish a threshold (e.g., 3 consecutive failures on the same error) that directs the agent to abort the autonomous loop and require human intervention.
- **Failures as Diagnostic Signals:** Write explicit rules forbidding the agent from silently hiding or working around tool failures. Mandate that every error must be reported and treated as a critical diagnostic signal.
- **Workspace-Centric Experimentation (Ratchet Loops):** Instruct the agent to follow a strict "Modify → Evaluate → Retain/Discard" loop within the working tree.
  - *Define Workspace Rollbacks:* Explicitly instruct the agent to use workspace-level primitives (e.g., `git restore`) for discarding failed local experiments.
  - *Protect Version History:* Explicitly ban the use of history-altering commands (e.g., `git revert`, `amend`) as casual 'undo' mechanisms for draft work.
