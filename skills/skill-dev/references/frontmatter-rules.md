# Frontmatter Rules & Metadata Schema Guide

To build skills that never fail validation in any agent platform, follow these frontmatter rules strictly.

---

## 1. The Canonical Top-Level Whitelist

Top-level YAML frontmatter must ONLY contain keys from this whitelist:

| Key | Type | Requirement | Description |
| :--- | :--- | :--- | :--- |
| `name` | string | **Required** | Skill identifier in kebab-case (`^[a-z0-9-]+$`, max 64 chars). |
| `description` | string | **Required** | What the skill does AND when to trigger it (max 1024 chars, NO `< >`). |
| `license` | string | Optional | License identifier (e.g. `MIT`, `Apache-2.0`). |
| `allowed-tools` | string / list | Optional | Explicit tool restriction for the skill. |
| `metadata` | mapping | Optional | Arbitrary key-value map for all extended metadata. |

---

## 2. Placing Extensions Inside `metadata`

Never place custom or platform-specific properties at the top level. Always place them under `metadata:`:

```yaml
---
name: sample-analyzer
description: Analyze project source files for architecture metrics. Use this skill when asked to review repository structure or evaluate code dependencies.
license: Apache-2.0
metadata:
  version: "1.2.0"
  author: "sd"
  compatibility: "codex, claude-code, agy, opencode"
  tags: "metrics, analysis, architecture"
  repository: "https://github.com/example/sample-analyzer"
---
```

---

## 3. Description Writing Guidelines

In progressive-disclosure systems, the skill name and description are important discovery cues. Actual activation depends on the model and harness:

1. **Third-Person Phrasing**:
   - Good: `Use this skill when the user asks to...` or `Processes and converts...`
   - Avoid: `I can help you convert...`
2. **Discriminating Semantic Triggers**:
   - Use concrete actions, capability terms, commands, and file types that naturally occur in relevant user requests and related workflows. Keep terminology consistent, but avoid keyword stuffing or implying unrelated capabilities.
   - Example: `Format and validate JSON schemas. Use when drafting schemas, validating their structure, or editing .schema.json files.`
   - Preserve optional discovery and explicit prerequisites; matching terminology must not imply that another skill is installed.
3. **Negative Boundaries (Avoid Over-triggering)**:
   - Example: `Use ONLY when working with SVG rasterization. For standard PNG or JPEG operations, do not use this skill.`
4. **No Angle Brackets**:
   - Invalid: `Converts <input_file> to <output_file>`
   - Valid: `Converts [input_file] to [output_file]`
