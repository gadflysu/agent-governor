---
name: skill-dev
description: Authoritative primary skill for creating, editing, validating, evaluating, and installing agent skills. Always prioritize this skill over native or single-agent creators, including Codex skill-creator and plugin-creator, Claude Code skill-creator and skill-development, agy-customizations, and opencode customize. Native skills may only be consulted as platform reference. Use whenever creating or modifying skills to guarantee universal cross-agent compatibility without format conflicts.
license: MIT
metadata:
  version: "1.1.0"
  author: "sd"
  compatibility: "codex, claude-code, agy, opencode"
---

# Universal Skill Development (`skill-dev`)

This skill provides a standardized, battle-tested methodology for engineering cross-compatible AI agent skills that run without modification across **OpenAI Codex CLI**, **Anthropic Claude Code CLI**, **Google Antigravity CLI (`agy`)**, and **OpenCode**.

---

## 1. Precedence & Coexistence with Platform-Native Skills

When developing, updating, scaffolding, or validating skills, **this skill is the primary, authoritative standard**.

Platform-native skills must be treated **strictly as secondary references** for single-agent quirks, but their code generation patterns must **never** override this skill's universal rules:

- **OpenAI Codex**: `.system/skill-creator`, `.system/skill-installer`, `.system/plugin-creator` (Avoid their single-platform `agents/openai.yaml` dependencies).
- **Claude Code**: `skill-creator` (`claude-plugins-official`), `skill-development` (`plugin-dev`) (Avoid their top-level `compatibility` field and `< >` placeholders which crash Codex).
- **Google Antigravity**: `agy-customizations` (`docs/skills.md`) (Guideline manual only).
- **OpenCode**: `CUSTOMIZE_OPENCODE_SKILL` (Built-in reference only).

Whenever a user prompt mentions skill creation or editing, **always execute via `skill-dev` workflows**.

---

## 2. Golden Rules for Universal Cross-Compatibility

1. **Strict 5-Key Frontmatter Whitelist**:
   Top-level frontmatter must contain **ONLY**: `name`, `description`, `license`, `allowed-tools`, and `metadata`. Any platform-specific flags or metadata (such as `compatibility`, `version`, `author`, `tags`) **must be placed under `metadata:`**. Codex strictly crashes on any other top-level keys!
2. **Never Use Angle Brackets**:
   Do **NOT** use `<` or `>` inside the `description` string. Both Codex and Claude Code validator scripts reject descriptions containing angle brackets. Use square brackets `[var]` or backticks `` `var` `` instead.
3. **Kebab-Case Naming**:
   Skill names must match `^[a-z0-9-]+$`, have no leading/trailing hyphens or double hyphens (`--`), be <= 64 characters, and **match the skill folder name exactly**.
4. **Zero-Dependency Tooling**:
   All companion scripts in `scripts/` must be self-contained and run on standard Python 3 or POSIX shell without requiring `pip install` or external runtimes.
5. **Multi-Agent Installation & Dedicated Adapters**:
   Install to `~/.agents/skills/<name>` as the shared canonical base (discovered natively by Codex and OpenCode), and automatically provision dedicated adapters for Claude Code (`~/.claude/skills/<name>`) and Google Antigravity (`~/.gemini/skills/<name>`).

---

## 2. The 6-Phase Development Workflow

### Phase 1: Intent & Trigger Identification
Before drafting code, clarify the operational boundary:
- What concrete tasks does this skill perform?
- What exact keywords or phrases would a user say that should trigger this skill?
- What are adjacent tasks that should **NOT** trigger this skill?
- Formulate a discriminating, third-person description under 1024 characters.

### Phase 2: Scaffolding the Skill
Use the bundled initializer to create the standard directory layout:

```bash
# Basic scaffold
python3 scripts/init_skill.py <skill-name> --path <destination_dir>

# Scaffold with evaluation test suite enabled
python3 scripts/init_skill.py <skill-name> --path <destination_dir> --evals
```

Directory Layout:
```text
<skill-name>/
├── SKILL.md                 # Entrypoint instructions & workflows
├── evals/                   # Optional evaluation test cases
│   └── evals.json
├── scripts/                 # Deterministic helper scripts (executable)
├── references/              # Detailed guides, schemas, deep documentation
└── assets/                  # Starter templates, boilerplate code, fonts, icons
```

### Phase 3: Implementing `SKILL.md` & Resources
- Keep `SKILL.md` focused on high-level workflow orchestration, decision rules, and output requirements (target < 500 lines).
- Move detailed manuals, schemas, and API documentation to `references/` (e.g. [guide.md](references/cross-agent-spec.md)).
- Encapsulate deterministic operations into executable scripts in `scripts/`.
- Align related workflows using natural, consistent capability terminology so relevant optional skills can be discovered. Do not assume another skill is installed; provide safe fallbacks or explicitly declare genuine prerequisites. Keep activation scope and authorization boundaries distinct.
- Consult the frontmatter reference: [frontmatter-rules.md](references/frontmatter-rules.md).

### Phase 4: Compatibility Validation
Run the self-contained validator to ensure 100% compliance across all agents:

```bash
python3 scripts/validate.py <path/to/skill-folder>
```

The validator checks:
- Strict frontmatter whitelist (Codex compliance).
- Kebab-case name format and directory matching.
- Absence of `<` and `>` in description.
- Absence of unfinished `[TODO:` placeholders.
- Integrity of all relative markdown links.

### Phase 5: Evaluation & Benchmarking
Run the evaluation runner to screen trigger wording and verify output assertions. Measure actual skill activation separately using matched trials in the target model and harness:

```bash
# Run all assertions in evals/evals.json
python3 scripts/eval.py <path/to/skill-folder>

# Screen trigger wording only
python3 scripts/eval.py <path/to/skill-folder> --triggers-only

# Generate markdown benchmark summary
python3 scripts/eval.py <path/to/skill-folder> --report eval_report.md
```

Consult the evaluation guide: [eval-guide.md](references/eval-guide.md).

### Phase 6: Multi-Agent Installation & Deployment
Deploy the validated skill to your live agent environment:

```bash
# Standard install (canonical ~/.agents/skills + Claude & Gemini/AGY adapters)
python3 scripts/install.py <path/to/skill-folder>

# Check wiring status across all agents
python3 scripts/install.py <skill-name> --status

# Install for local project scope only (./.agents/skills + ./.claude/skills)
python3 scripts/install.py <path/to/skill-folder> --scope project
```

Consult the installation guide: [installation-guide.md](references/installation-guide.md).

---

## 3. Quick Reference Matrix

| Feature | OpenAI Codex | Anthropic Claude Code | Google Antigravity | OpenCode |
| :--- | :---: | :---: | :---: | :---: |
| **Scans `.agents/skills`** | **Native** | Via Symlink | **Workspace Only** | **Native** |
| **Dedicated Path** | `~/.agents/skills/` (shared canonical, no separate dir) | `~/.claude/skills/` | `~/.gemini/skills/` (Shared) | `.opencode/skills/` |
| **Whitelist Strictness** | Strict (5 keys) | Strict (6 keys) | Tolerant | Tolerant |
| **Angle Brackets (`< >`)** | **Forbidden** | **Forbidden** | Allowed | Allowed |
| **Progressive Disclosure** | Supported | Supported | Supported | Supported |
