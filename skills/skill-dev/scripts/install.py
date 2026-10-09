#!/usr/bin/env python3
"""
Multi-Agent Universal Skill Installer.
Installs skills into the canonical .agents/skills repository (satisfying Codex and OpenCode natively),
and automatically provisions symlink or copy adapters for Claude Code and Google Antigravity.
"""

import os
import sys
import shutil
import argparse
from pathlib import Path

# Import local validator
SCRIPT_DIR = Path(__file__).parent.resolve()
sys.path.insert(0, str(SCRIPT_DIR))
try:
    from validate import validate_skill
except ImportError:
    validate_skill = None


def resolve_destinations(scope: str, base_dir: Path = None):
    """Determine the destination directories based on scope."""
    if scope == "global":
        home = Path.home()
        agents_dir = home / ".agents" / "skills"
        claude_dir = home / ".claude" / "skills"
        gemini_dir = home / ".gemini" / "skills"
    else:
        root = base_dir or Path.cwd()
        agents_dir = root / ".agents" / "skills"
        claude_dir = root / ".claude" / "skills"
        gemini_dir = root / ".agents" / "skills"

    return agents_dir, claude_dir, gemini_dir


def check_status(skill_name: str, scope: str = "global"):
    """Check the installation status of a skill across all agent paths."""
    agents_dir, claude_dir, gemini_dir = resolve_destinations(scope)
    print(f"\n--- Installation Status for '{skill_name}' ({scope} scope) ---")

    targets = [
        ("Agents Base (Codex/OpenCode)", agents_dir / skill_name),
        ("Claude Code Adapter", claude_dir / skill_name),
        ("Antigravity Shared Adapter", gemini_dir / skill_name),
    ]

    for label, path in targets:
        if path.is_symlink():
            target = os.readlink(path)
            exists = path.exists()
            status = f"SYMLINK -> {target} {'(OK)' if exists else '(BROKEN)'}"
        elif path.is_dir():
            status = "DIRECTORY (Standalone Copy)"
        else:
            status = "NOT INSTALLED"
        print(f"  {label:<34}: {status}")
    print("")


def install_skill(
    source_path: str,
    scope: str = "global",
    claude_mode: str = "symlink",
    gemini_mode: str = "symlink",
    dry_run: bool = False,
    force: bool = False
):
    source = Path(source_path).resolve()
    if not source.is_dir():
        print(f"Error: Source path '{source}' is not a directory.")
        return False

    skill_name = source.name

    # Step 1: Validate skill before installing
    if validate_skill:
        is_valid, issues = validate_skill(str(source))
        if not is_valid and not force:
            print(f"Validation FAILED for '{skill_name}'. Aborting installation.")
            for iss in issues:
                print(f"  - {iss}")
            print("\nUse --force to override validation errors.")
            return False

    agents_dir, claude_dir, gemini_dir = resolve_destinations(scope)

    print(f"\nDeploying skill '{skill_name}' (Scope: {scope})")
    print(f"  Source: {source}")

    # Step 1: Install to .agents/skills (Canonical Base)
    agents_dest = agents_dir / skill_name
    print(f"\n[1/3] Canonical Base (.agents/skills) -> Natively discovered by Codex, OpenCode")
    if dry_run:
        print(f"  [DRY-RUN] Would create {agents_dir} and link/copy {source} -> {agents_dest}")
    else:
        agents_dir.mkdir(parents=True, exist_ok=True)
        if agents_dest.exists() or agents_dest.is_symlink():
            if agents_dest.is_symlink():
                agents_dest.unlink()
            else:
                shutil.rmtree(agents_dest)
        # In global/project scope, create symlink to source if source is elsewhere; otherwise copy
        if source != agents_dest:
            try:
                agents_dest.symlink_to(source)
                print(f"  Created symlink: {agents_dest} -> {source}")
            except Exception as e:
                # Fallback to copy if symlink is prohibited
                shutil.copytree(source, agents_dest)
                print(f"  Copied skill to: {agents_dest}")

    # Step 2: Claude Code Adapter (~/.claude/skills)
    print(f"\n[2/3] Claude Code Adapter (.claude/skills)")
    claude_dest = claude_dir / skill_name
    if dry_run:
        print(f"  [DRY-RUN] Would provision {claude_dest} via mode '{claude_mode}' pointing to {agents_dest}")
    else:
        claude_dir.mkdir(parents=True, exist_ok=True)
        if claude_dest.exists() or claude_dest.is_symlink():
            if claude_dest.is_symlink():
                claude_dest.unlink()
            else:
                shutil.rmtree(claude_dest)

        if claude_mode == "symlink":
            # Symlink to the canonical agents destination
            target = agents_dest if agents_dest.exists() else source
            try:
                claude_dest.symlink_to(target)
                print(f"  Created Claude symlink: {claude_dest} -> {target}")
            except Exception as e:
                shutil.copytree(source, claude_dest)
                print(f"  Symlink failed ({e}), copied skill to: {claude_dest}")
        else:
            shutil.copytree(source, claude_dest)
            print(f"  Copied standalone copy to: {claude_dest}")

    # Step 3: Antigravity Shared Adapter (~/.gemini/skills)
    print(f"\n[3/3] Antigravity Shared Adapter (.gemini/skills)")
    gemini_dest = gemini_dir / skill_name
    if gemini_dir == agents_dir:
        print(f"  Project scope: Antigravity discovers .agents/skills natively (already provisioned in [1/3]).")
    elif dry_run:
        print(f"  [DRY-RUN] Would provision {gemini_dest} via mode '{gemini_mode}' pointing to {agents_dest}")
    else:
        gemini_dir.mkdir(parents=True, exist_ok=True)
        if gemini_dest.exists() or gemini_dest.is_symlink():
            if gemini_dest.is_symlink():
                gemini_dest.unlink()
            else:
                shutil.rmtree(gemini_dest)

        if gemini_mode == "symlink":
            target = agents_dest if agents_dest.exists() else source
            try:
                gemini_dest.symlink_to(target)
                print(f"  Created Antigravity symlink: {gemini_dest} -> {target}")
            except Exception as e:
                shutil.copytree(source, gemini_dest)
                print(f"  Symlink failed ({e}), copied skill to: {gemini_dest}")
        else:
            shutil.copytree(source, gemini_dest)
            print(f"  Copied standalone copy to: {gemini_dest}")

    print(f"\nSUCCESS: Skill '{skill_name}' successfully installed and ready for all 4 agents!\n")
    return True


def uninstall_skill(skill_name: str, scope: str = "global", dry_run: bool = False):
    """Uninstall a skill from all targets."""
    agents_dir, claude_dir, gemini_dir = resolve_destinations(scope)
    print(f"\nUninstalling skill '{skill_name}' (Scope: {scope})...")

    targets = [
        ("Agents base", agents_dir / skill_name),
        ("Claude adapter", claude_dir / skill_name),
    ]
    if gemini_dir != agents_dir:
        targets.append(("Antigravity adapter", gemini_dir / skill_name))

    for label, path in targets:
        if path.is_symlink():
            if dry_run:
                print(f"  [DRY-RUN] Would remove symlink: {path}")
            else:
                path.unlink()
                print(f"  Removed symlink: {path}")
        elif path.is_dir():
            if dry_run:
                print(f"  [DRY-RUN] Would remove directory: {path}")
            else:
                shutil.rmtree(path)
                print(f"  Removed directory: {path}")
        else:
            print(f"  {label}: Not present ({path})")

    print(f"\nDone.")


def main():
    parser = argparse.ArgumentParser(description="Multi-Agent Universal Skill Installer")
    parser.add_argument("skill", help="Path to skill directory (or skill name when using --status / --uninstall)")
    parser.add_argument("--scope", choices=["global", "project"], default="global", help="Install scope (default: global)")
    parser.add_argument("--claude-mode", choices=["symlink", "copy"], default="symlink", help="Provisioning mode for Claude Code (default: symlink)")
    parser.add_argument("--gemini-mode", choices=["symlink", "copy"], default="symlink", help="Provisioning mode for Antigravity/Gemini (default: symlink)")
    parser.add_argument("--dry-run", action="store_true", help="Preview actions without making filesystem changes")
    parser.add_argument("--status", action="store_true", help="Check installation status across all agents")
    parser.add_argument("--uninstall", action="store_true", help="Uninstall skill from agent directories")
    parser.add_argument("--force", action="store_true", help="Bypass pre-installation validation checks")

    args = parser.parse_args()

    skill_name = Path(args.skill).name

    if args.status:
        check_status(skill_name, scope=args.scope)
        sys.exit(0)

    if args.uninstall:
        uninstall_skill(skill_name, scope=args.scope, dry_run=args.dry_run)
        sys.exit(0)

    success = install_skill(
        source_path=args.skill,
        scope=args.scope,
        claude_mode=args.claude_mode,
        gemini_mode=args.gemini_mode,
        dry_run=args.dry_run,
        force=args.force
    )
    sys.exit(0 if success else 1)


if __name__ == "__main__":
    main()
