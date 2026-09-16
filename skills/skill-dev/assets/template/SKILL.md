---
name: example-skill
description: Comprehensive workflow description. Use this skill when the user asks to perform operations related to example-skill.
license: MIT
metadata:
  version: "0.1.0"
  author: "sd"
  compatibility: "codex, claude-code, agy, opencode"
---

# Example Skill

High-level summary of what this skill enables the agent to accomplish.

## Golden Rules

1. **Deterministic Helpers**: Encapsulate non-trivial, repeated, or brittle commands in `scripts/`.
2. **Progressive Disclosure**: Keep this file focused on workflows and decision trees; place schemas and manuals in `references/`.
3. **Verification**: Always test outputs before reporting completion.

## Main Workflow

1. Step 1: Parse input requirements.
2. Step 2: Execute helper script: [run.sh](scripts/run.sh) (if applicable).
3. Step 3: Consult reference specifications: [guide.md](references/guide.md).
