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


def _provision_adapter(
    label: str,
    source: Path,
    dest_dir: Path,
    dest: Path,
    agents_dest: Path,
    mode: str,
    dry_run: bool,
) -> bool:
    """Provision a platform adapter directory, preserving an in-place source directory."""
    if not dest.is_symlink() and source == dest.resolve():
        print(f"  Source is already the {label} adapter; preserving: {dest}")
        return True
    if dry_run:
        print(f"  [DRY-RUN] Would provision {dest} via mode '{mode}' pointing to {agents_dest}")
        return True

    try:
        dest_dir.mkdir(parents=True, exist_ok=True)
        if dest.exists() or dest.is_symlink():
            if dest.is_symlink():
                dest.unlink()
            else:
                shutil.rmtree(dest)

        if mode == "symlink":
            target = agents_dest if agents_dest.exists() else source
            try:
                dest.symlink_to(target)
                print(f"  Created {label} symlink: {dest} -> {target}")
                return True
            except OSError as e:
                shutil.copytree(source, dest)
                print(f"  Symlink failed ({e}), copied skill to: {dest}")
                return True

        shutil.copytree(source, dest)
        print(f"  Copied standalone copy to: {dest}")
        return True
    except (OSError, shutil.Error) as e:
        print(f"  WARNING: {label} adapter failed ({e})")
        return False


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
    canonical_ok = True
    print(f"\n[1/3] Canonical Base (.agents/skills) -> Natively discovered by Codex, OpenCode")
    if source == agents_dest.resolve():
        print(f"  Source is already the canonical base; preserving: {agents_dest}")
    elif dry_run:
        print(f"  [DRY-RUN] Would create {agents_dir} and link/copy {source} -> {agents_dest}")
    else:
        try:
            agents_dir.mkdir(parents=True, exist_ok=True)
            if agents_dest.exists() or agents_dest.is_symlink():
                if agents_dest.is_symlink():
                    agents_dest.unlink()
                else:
                    shutil.rmtree(agents_dest)
            # Link external sources, falling back to a copy if symlinks are prohibited.
            try:
                agents_dest.symlink_to(source)
                print(f"  Created symlink: {agents_dest} -> {source}")
            except OSError:
                # Fallback to copy if symlink is prohibited (e.g. filesystem without symlinks)
                shutil.copytree(source, agents_dest)
                print(f"  Copied skill to: {agents_dest}")
        except (OSError, shutil.Error) as e:
            # Destination directory unwritable (sandbox/permissions): skip instead of crashing.
            canonical_ok = False
            print(f"  WARNING: canonical base unavailable, skipped ({e})")
            print("           Adapters below will point directly at the source directory.")
            print("           Codex/OpenCode global discovery needs a writable ~/.agents/skills.")
            if agents_dest.exists() and not agents_dest.is_symlink() and agents_dest.resolve() != source:
                shutil.rmtree(agents_dest, ignore_errors=True)  # clean up any partial copy

    # Step 2: Claude Code Adapter (~/.claude/skills)
    print(f"\n[2/3] Claude Code Adapter (.claude/skills)")
    claude_dest = claude_dir / skill_name
    claude_ok = _provision_adapter(
        "Claude", source, claude_dir, claude_dest, agents_dest, claude_mode, dry_run
    )

    # Step 3: Antigravity Shared Adapter (~/.gemini/skills)
    print(f"\n[3/3] Antigravity Shared Adapter (.gemini/skills)")
    gemini_dest = gemini_dir / skill_name
    if gemini_dir == agents_dir:
        print(f"  Project scope: Antigravity discovers .agents/skills natively (already provisioned in [1/3]).")
        gemini_ok = canonical_ok
    else:
        gemini_ok = _provision_adapter(
            "Antigravity", source, gemini_dir, gemini_dest, agents_dest, gemini_mode, dry_run
        )

    failed = [
        name
        for name, ok in (
            ("canonical base", canonical_ok),
            ("claude adapter", claude_ok),
            ("gemini adapter", gemini_ok),
        )
        if not ok
    ]
    if not failed:
        print(f"\nSUCCESS: Skill '{skill_name}' successfully installed and ready for all 4 agents!\n")
        return True
    if canonical_ok or claude_ok or gemini_ok:
        print(f"\nPARTIAL: Skill '{skill_name}' installed, but skipped: {', '.join(failed)}.\n")
        return True
    print(f"\nFAILED: Skill '{skill_name}' could not be installed anywhere.\n")
    return False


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
