#!/usr/bin/env python3
"""
Scaffolding tool for Universal Agent Skills.
Generates compliant skill structures compatible with Codex, Claude Code, Antigravity (agy), and OpenCode.
"""

import os
import re
import sys
import json
import argparse
from pathlib import Path

# Import local validator
SCRIPT_DIR = Path(__file__).parent.resolve()
sys.path.insert(0, str(SCRIPT_DIR))
try:
    from validate import validate_skill
except ImportError:
    validate_skill = None


STARTER_SKILL_MD = """---
name: {name}
description: >
  {description}
license: MIT
metadata:
  version: "0.1.0"
  author: "{author}"
  compatibility: "codex, claude-code, agy, opencode"
---

# {title}

Provide concise, actionable instructions here for what this skill enables the agent to do.

## Golden Rules

1. **Deterministic Execution**: Delegate repetitive, fragile, or complex tasks to scripts in `scripts/`.
2. **Progressive Disclosure**: Keep this entrypoint lean (<500 lines); offload deep references or schemas to `references/`.
3. **Validation**: Always verify intermediate and final outputs.

## Workflow

1. Step 1: Analyze user requirements.
2. Step 2: Run deterministic helper: `scripts/run.sh` (if applicable).
3. Step 3: Consult reference guidelines: [guide.md](references/guide.md) (if applicable).
"""

STARTER_EVALS_JSON = """{{
  "skill_name": "{name}",
  "triggers": {{
    "positive": [
      "Help me use {name} to accomplish the main workflow",
      "Run {name} on my project"
    ],
    "negative": [
      "What is the weather today?",
      "Write a generic hello world in python"
    ]
  }},
  "evals": [
    {{
      "id": "eval-1",
      "name": "basic-workflow-test",
      "prompt": "Use {name} to perform a standard execution",
      "expected_output": "The task should complete successfully with expected outputs",
      "assertions": [
        {{
          "id": "check-output",
          "type": "file_exists",
          "path": "output.txt",
          "description": "Expected output file should be generated"
        }}
      ]
    }}
  ]
}}
"""


def init_skill(
    name: str,
    dest_dir: Path,
    description: str = "",
    author: str = "sd",
    with_evals: bool = False,
    resources: list = None
):
    name = name.strip()
    if not re.match(r"^[a-z0-9-]+$", name) or name.startswith("-") or name.endswith("-") or "--" in name:
        print(f"Error: Skill name '{name}' must be kebab-case (lowercase, digits, hyphens only, no leading/trailing hyphens).")
        return False

    skill_folder = dest_dir / name
    if skill_folder.exists():
        print(f"Error: Directory already exists at {skill_folder}")
        return False

    skill_folder.mkdir(parents=True, exist_ok=True)

    # Format human-readable title
    title = " ".join(word.capitalize() for word in name.split("-"))
    if not description:
        description = f"Provides specialized capabilities for {name}. Use this skill when the user asks for operations related to {name}."

    # Write SKILL.md
    skill_md = skill_folder / "SKILL.md"
    skill_md.write_text(
        STARTER_SKILL_MD.format(
            name=name,
            description=description.strip(),
            author=author,
            title=title
        ),
        encoding="utf-8"
    )

    # Resource directories
    res_set = set(resources or ["scripts", "references", "assets"])
    if with_evals:
        res_set.add("evals")

    for res in res_set:
        res_dir = skill_folder / res
        res_dir.mkdir(exist_ok=True)
        if res == "evals":
            (res_dir / "evals.json").write_text(
                STARTER_EVALS_JSON.format(name=name),
                encoding="utf-8"
            )
        elif res == "references":
            (res_dir / "guide.md").write_text(
                f"# {title} Reference Guide\n\nDetailed specifications, edge cases, and reference material.\n",
                encoding="utf-8"
            )
        elif res == "scripts":
            (res_dir / ".gitkeep").write_text("", encoding="utf-8")
        elif res == "assets":
            (res_dir / ".gitkeep").write_text("", encoding="utf-8")

    print(f"Initialized universal skill '{name}' at: {skill_folder}")

    # Validate output
    if validate_skill:
        valid, issues = validate_skill(str(skill_folder))
        if valid:
            print(f"Validation: PASSED (100% compliant with multi-agent spec)")
        else:
            print(f"Validation: WARNING ({len(issues)} issue(s)):")
            for iss in issues:
                print(f"  - {iss}")

    return True


def main():
    parser = argparse.ArgumentParser(description="Initialize a new Universal Agent Skill")
    parser.add_argument("name", help="Skill identifier in kebab-case (e.g., pdf-tools, db-migrator)")
    parser.add_argument("--path", default=".", help="Parent directory where the skill will be created (default: .)")
    parser.add_argument("--description", default="", help="Initial trigger description for SKILL.md")
    parser.add_argument("--author", default="sd", help="Author name (stored in metadata.author)")
    parser.add_argument("--evals", action="store_true", help="Scaffold evals/evals.json for benchmarking")
    parser.add_argument("--resources", default="scripts,references,assets", help="Comma-separated subdirectories to create")

    args = parser.parse_args()
    dest = Path(args.path).expanduser().resolve()
    resources = [r.strip() for r in args.resources.split(",") if r.strip()]

    success = init_skill(
        name=args.name,
        dest_dir=dest,
        description=args.description,
        author=args.author,
        with_evals=args.evals,
        resources=resources
    )
    sys.exit(0 if success else 1)


if __name__ == "__main__":
    main()
