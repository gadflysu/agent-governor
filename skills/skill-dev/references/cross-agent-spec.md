# Cross-Agent Architectural Specification & Loader Matrix

This document provides a deep technical analysis of how OpenAI Codex, Anthropic Claude Code, Google Antigravity (agy), and OpenCode discover, parse, validate, and invoke skills.

---

## 1. Loader & Discovery Mechanics

| Agent | Discovery Paths | Discovery Mechanism | Strict Whitelist Check? |
| :--- | :--- | :--- | :--- |
| **OpenAI Codex** | 1. Workspace: `<repo>/.agents/skills/`<br>2. Global: `~/.agents/skills/` | Natively scans `.agents/skills` recursively for `**/SKILL.md` | **YES (Hard crash on unwhitelisted keys)** |
| **Anthropic Claude Code** | 1. Workspace: `<repo>/.claude/skills/`<br>2. Global: `~/.claude/skills/`<br>3. Plugins in `~/.claude/plugins/` | Scans `.claude/skills` for directories containing `SKILL.md` | **YES (Validator strictly allows 6 keys)** |
| **Google Antigravity (`agy`)** | 1. Workspace: `<repo>/.agents/skills/`<br>2. Shared: `~/.gemini/skills/`<br>3. Global: `~/.gemini/antigravity-cli/skills/`<br>4. Builtin: `~/.gemini/antigravity-cli/builtin/skills/` | Scans workspace `.agents/skills` up to repo root; loads shared skills from `~/.gemini/skills/` | **NO (Tolerant; loads standard keys)** |
| **OpenCode** | 1. Workspace: `<repo>/.opencode/skills/`<br>2. Auto-loaded: `~/.agents/skills/`<br>3. Auto-loaded: `~/.claude/skills/` | Hardcoded auto-loader reads both `~/.agents/skills` and `~/.claude/skills` | **NO (Unknown keys routed to options)** |

---

## 2. Key Takeaways for Developers

### Multi-Agent Ecosystem Hub Topology
- **OpenAI Codex & OpenCode**: Natively discover global skills in `~/.agents/skills`.
- **Google Antigravity (`agy`)**: Natively discovers project skills in `<repo>/.agents/skills`, and user-shared global skills in `~/.gemini/skills/`.
- **Anthropic Claude Code**: Strictly discovers skills in `~/.claude/skills/`.
- **Conclusion**: Placing skills in `~/.agents/skills` as the canonical base and providing dedicated symlinks in `~/.claude/skills` and `~/.gemini/skills` guarantees 100% cross-agent coverage across all 4 platforms on a machine.

---

## 3. Strict Frontmatter Property Whitelist Comparison

```python
# Codex allowed_properties in quick_validate.py
CODEX_ALLOWED = {"name", "description", "license", "allowed-tools", "metadata"}

# Claude Code allowed_properties in quick_validate.py
CLAUDE_ALLOWED = {"name", "description", "license", "allowed-tools", "metadata", "compatibility"}
```

### The Incompatibility Pitfall:
- If you declare `compatibility: "..."` at the top level of `SKILL.md`, **Claude Code** will accept it, but **Codex will fail with an unexpected key error**.
- If you declare `version: "1.0.0"` or `author: "..."` at the top level, **both Codex and Claude Code will reject the skill**.

### The Solution:
Only use the intersection of canonical keys:
```yaml
---
name: your-skill-name
description: Clear, third-person trigger description.
license: MIT
metadata:
  version: "1.0.0"
  author: "sd"
  compatibility: "codex, claude-code, agy, opencode"
---
```

---

## 4. Prohibited Formatting Rules

1. **Angle Brackets (`<` and `>`)**:
   - Both Codex and Claude Code validator scripts check: `if '<' in description or '>' in description: return False`.
   - Never write: `description: "Edits <filename>"`
   - Always write: `description: "Edits [filename]"` or `description: "Edits 'filename'"`
2. **Name Constraints**:
   - Must match regex: `^[a-z0-9-]+$`
   - Length must not exceed 64 characters.
   - Folder name must match `name` exactly.
3. **Description Constraints**:
   - Length must not exceed 1024 characters.
   - Must contain concrete trigger phrases and boundary rules.
   - Cannot start with or contain `[TODO:`.
4. **Body Content Constraints**:
   - Cannot contain uncompleted `[TODO:` tags outside code blocks.
