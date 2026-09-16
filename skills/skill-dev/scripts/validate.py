#!/usr/bin/env python3
"""
Zero-dependency validator for Universal Agent Skills.
Enforces cross-compatibility across OpenAI Codex, Claude Code, Antigravity (agy), and OpenCode.
"""

import os
import re
import sys
import json
from pathlib import Path

MAX_NAME_LENGTH = 64
MAX_DESCRIPTION_LENGTH = 1024

# Codex strictly enforces this whitelist. Any property outside this will fail in Codex!
ALLOWED_PROPERTIES = {"name", "description", "license", "allowed-tools", "metadata"}


def parse_frontmatter(content: str):
    """
    Extract and parse YAML frontmatter.
    Uses PyYAML if installed; otherwise falls back to a built-in pure-Python parser.
    """
    if not content.startswith("---"):
        return None, "No YAML frontmatter found (must start with '---')"

    match = re.match(r"^---\r?\n(.*?)\r?\n---", content, re.DOTALL)
    if not match:
        return None, "Invalid frontmatter format (closing '---' not found)"

    raw_yaml = match.group(1)

    # Try PyYAML if available
    try:
        import yaml
        try:
            parsed = yaml.safe_load(raw_yaml)
            if isinstance(parsed, dict):
                return parsed, match.end()
            return None, "Frontmatter must be a YAML dictionary mapping"
        except yaml.YAMLError as e:
            return None, f"Invalid YAML in frontmatter: {e}"
    except ImportError:
        pass

    # Pure Python stdlib fallback YAML parser for frontmatter
    parsed = {}
    current_key = None
    nested_dict = None
    multiline_key = None
    multiline_lines = []

    lines = raw_yaml.splitlines()
    i = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()

        # Handle comments and empty lines
        if not stripped or stripped.startswith("#"):
            i += 1
            continue

        # Check indentation
        indent = len(line) - len(line.lstrip())

        # If currently collecting multiline scalar
        if multiline_key:
            if indent > 0:
                multiline_lines.append(stripped)
                i += 1
                continue
            else:
                # End of multiline scalar
                parsed[multiline_key] = " ".join(multiline_lines).strip()
                multiline_key = None
                multiline_lines = []

        # Nested dictionary key: value (e.g. metadata)
        if indent > 0 and current_key:
            if ":" in stripped:
                sub_k, sub_v = stripped.split(":", 1)
                sub_k = sub_k.strip().strip("'\"")
                sub_v = sub_v.strip().strip("'\"")
                if nested_dict is None:
                    nested_dict = {}
                    parsed[current_key] = nested_dict
                nested_dict[sub_k] = sub_v
            i += 1
            continue

        # Top-level key
        if ":" in line:
            current_key, val = line.split(":", 1)
            current_key = current_key.strip().strip("'\"")
            val = val.strip()
            nested_dict = None

            if val in (">", ">-", "|", "|-"):
                multiline_key = current_key
                multiline_lines = []
            elif val == "":
                # Could be parent of a nested dictionary
                parsed[current_key] = {}
                nested_dict = parsed[current_key]
            else:
                # Strip wrapping quotes if any
                clean_val = val
                if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
                    clean_val = val[1:-1]
                parsed[current_key] = clean_val
        i += 1

    if multiline_key:
        parsed[multiline_key] = " ".join(multiline_lines).strip()

    return parsed, match.end()


def validate_skill(skill_path: str, verbose: bool = False):
    """
    Validate a skill directory against universal cross-agent requirements.
    Returns (is_valid: bool, issues: list[str])
    """
    path = Path(skill_path).resolve()
    issues = []

    if not path.is_dir():
        return False, [f"Skill path does not exist or is not a directory: {path}"]

    skill_md = path / "SKILL.md"
    if not skill_md.exists():
        return False, [f"SKILL.md not found in {path}"]

    try:
        content = skill_md.read_text(encoding="utf-8")
    except Exception as e:
        return False, [f"Failed to read SKILL.md: {e}"]

    # 1. Frontmatter parsing
    frontmatter, fm_end = parse_frontmatter(content)
    if frontmatter is None:
        return False, [f"Frontmatter parsing error: {fm_end}"]

    # 2. Strict Whitelist Checking
    unexpected_keys = set(frontmatter.keys()) - ALLOWED_PROPERTIES
    if unexpected_keys:
        unexpected_sorted = ", ".join(sorted(unexpected_keys))
        allowed_sorted = ", ".join(sorted(ALLOWED_PROPERTIES))
        issues.append(
            f"Strict Whitelist Violation: Unexpected key(s) in SKILL.md frontmatter: [{unexpected_sorted}]. "
            f"Codex validator will reject this. Allowed properties are: [{allowed_sorted}]. "
            f"Move any custom metadata (like 'compatibility', 'version', 'author') under the 'metadata:' dictionary."
        )

    # 3. Required Fields
    if "name" not in frontmatter:
        issues.append("Missing required field 'name' in frontmatter.")
    if "description" not in frontmatter:
        issues.append("Missing required field 'description' in frontmatter.")

    # 4. Name Validation
    name = str(frontmatter.get("name", "")).strip()
    if not name:
        issues.append("Field 'name' cannot be empty.")
    else:
        if not re.match(r"^[a-z0-9-]+$", name):
            issues.append(f"Name '{name}' must be kebab-case (lowercase letters, digits, and hyphens only).")
        if name.startswith("-") or name.endswith("-") or "--" in name:
            issues.append(f"Name '{name}' cannot start/end with a hyphen or contain consecutive hyphens ('--').")
        if len(name) > MAX_NAME_LENGTH:
            issues.append(f"Name '{name}' is too long ({len(name)} chars). Maximum is {MAX_NAME_LENGTH} characters.")
        if path.name != name:
            issues.append(f"Directory name mismatch: folder is '{path.name}' but frontmatter name is '{name}'.")

    # 5. Description Validation
    description = str(frontmatter.get("description", "")).strip()
    if not description:
        issues.append("Field 'description' cannot be empty.")
    else:
        if len(description) > MAX_DESCRIPTION_LENGTH:
            issues.append(f"Description is too long ({len(description)} chars). Maximum is {MAX_DESCRIPTION_LENGTH} characters.")
        if "<" in description or ">" in description:
            issues.append("Description contains angle brackets ('<' or '>'). This triggers parsing failures in Codex/Claude Code validators.")
        if "[TODO:" in description:
            issues.append("Description contains an unfinished '[TODO:' placeholder.")

    # 6. Body Content Validation
    body = content[fm_end:] if isinstance(fm_end, int) else ""
    fence_marker = None
    fence_length = 0

    for idx, line in enumerate(body.splitlines(), start=1):
        # Code fence tracking
        fence = re.match(r"^[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)?(`{3,}|~{3,})(.*)$", line)
        if fence:
            marker = fence.group(1)
            if fence_marker is None:
                fence_marker = marker[0]
                fence_length = len(marker)
            elif marker[0] == fence_marker and len(marker) >= fence_length:
                fence_marker = None
                fence_length = 0
            continue

        # Un-fenced TODO check
        if fence_marker is None and re.search(r"\[TODO:[^\]]*\]", line):
            issues.append(f"Body line {idx} contains an uncompleted '[TODO:' placeholder outside code fences.")

    # 7. Internal Markdown Link Validation
    # Links matching [text](relative/path)
    links = re.findall(r"\[([^\]]+)\]\(([^)]+)\)", body)
    for link_text, link_target in links:
        # Ignore external URLs, anchors, or mailto
        if link_target.startswith(("http://", "https://", "#", "mailto:")):
            continue
        # Strip query or anchor in relative path
        clean_target = link_target.split("#")[0].split("?")[0].strip()
        if not clean_target:
            continue
        target_path = (path / clean_target).resolve()
        if not target_path.exists():
            issues.append(f"Broken relative link: '{link_target}' (linked as '{link_text}') does not exist on disk.")

    is_valid = len(issues) == 0
    return is_valid, issues


def main():
    import argparse
    parser = argparse.ArgumentParser(description="Zero-dependency Universal Skill Validator")
    parser.add_argument("path", help="Path to the skill directory")
    parser.add_argument("-v", "--verbose", action="store_true", help="Print detailed validation logs")
    parser.add_argument("--json", action="store_true", help="Output results as JSON")

    args = parser.parse_args()

    is_valid, issues = validate_skill(args.path, verbose=args.verbose)

    if args.json:
        result = {
            "path": str(Path(args.path).resolve()),
            "valid": is_valid,
            "issues": issues,
        }
        print(json.dumps(result, indent=2))
        sys.exit(0 if is_valid else 1)

    skill_name = Path(args.path).name
    if is_valid:
        print(f"PASS: Skill '{skill_name}' is 100% compliant with Universal Multi-Agent Spec!")
        sys.exit(0)
    else:
        print(f"FAIL: Skill '{skill_name}' failed validation with {len(issues)} issue(s):")
        for i, issue in enumerate(issues, 1):
            print(f"  {i}. {issue}")
        sys.exit(1)


if __name__ == "__main__":
    main()
