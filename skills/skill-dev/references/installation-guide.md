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
           (Natively Scanned)   (Natively Scanned)
                    │                  │
           ┌────────┴───────┐   ┌──────┴─────────┐
           │  OpenAI Codex  │   │   Antigravity  │
           │      CLI       │   │    CLI (AGY)   │
           └────────────────┘   └────────────────┘
                    ▲
                    │ (Natively Auto-loaded)
                    │
           ┌────────┴───────┐
           │    OpenCode    │
           │      CLI       │
           └────────────────┘
                    │
                    │ (Symlink or Copy Adapter)
                    ▼
           ┌────────────────┐
           │  Claude Code   │
           │ ~/.claude/     │
           │  skills/<name> │
           └────────────────┘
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
4. **All four agents (Codex, AGY, OpenCode, Claude Code) can now immediately discover and use the skill.**

### Standalone Copy Mode (for Claude Code)
If you want Claude Code to have an isolated copy rather than a symlink:
```bash
python3 scripts/install.py /path/to/skill-folder --claude-mode copy
```

### Project-Level Installation
To install within the current project repository rather than global user directories:
```bash
python3 scripts/install.py /path/to/skill-folder --scope project
```
This deploys to:
- `./.agents/skills/<skill-name>`
- `./.claude/skills/<skill-name>`

### Checking Status
To inspect how any skill is wired across platforms:
```bash
python3 scripts/install.py <skill-name> --status
```

### Uninstalling
```bash
python3 scripts/install.py <skill-name> --uninstall
```
