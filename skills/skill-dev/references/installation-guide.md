# Multi-Agent Installation & Deployment Guide

This guide explains how skills are distributed and discovered across agent platforms on a single machine or within a project repository.

---

## 1. Discovery Topology

```text
               ┌───────────────────────────────┐
               │ Skill Source (Repo or Shared) │
               └──────────────┬────────────────┘
                              │
                              ▼
                ~/.agents/skills/<skill-name>
               (Canonical Ecosystem Repository)
                    ▲                  ▲
                    │                  │
           (Natively Scanned)   (Natively Auto-loaded)
                    │                  │
           ┌────────┴───────┐   ┌──────┴─────────┐
           │  OpenAI Codex  │   │    OpenCode    │
           │      CLI       │   │      CLI       │
           └────────────────┘   └────────────────┘
                    │                  │
                    │ (Dedicated       │ (Dedicated
                    │  Adapter)        │  Adapter)
                    ▼                  ▼
           ┌────────────────┐   ┌────────────────┐
           │  Claude Code   │   │  Antigravity   │
           │ ~/.claude/     │   │  ~/.gemini/    │
           │  skills/<name> │   │  skills/<name> │
           └────────────────┘   └────────────────┘
```

---

## 2. Using `scripts/install.py`

### Standard Install (Global)
```bash
python3 scripts/install.py /path/to/skill-folder
```
What this does:
1. Validates the skill using `validate.py`.
2. Creates or links the skill in `~/.agents/skills/<skill-name>`.
3. Creates a symlink in `~/.claude/skills/<skill-name>` pointing to `~/.agents/skills/<skill-name>`.
4. Creates a symlink in `~/.gemini/skills/<skill-name>` pointing to `~/.agents/skills/<skill-name>`.
5. **All four agents (Codex, AGY, OpenCode, Claude Code) can now immediately discover and use the skill.**

### Standalone Copy Mode (for Claude or Antigravity)
If you want isolated copies rather than symlinks:
```bash
python3 scripts/install.py /path/to/skill-folder --claude-mode copy --gemini-mode copy
```

### Project-Level Installation
To install within the current project repository rather than global user directories:
```bash
python3 scripts/install.py /path/to/skill-folder --scope project
```
This deploys to:
- `./.agents/skills/<skill-name>` (Natively discovered by Codex, OpenCode, and Antigravity)
- `./.claude/skills/<skill-name>` (Claude Code adapter)

### Checking Status
To inspect how any skill is wired across platforms:
```bash
python3 scripts/install.py <skill-name> --status
```

### Uninstalling
```bash
python3 scripts/install.py <skill-name> --uninstall
```
