#!/usr/bin/env bash
set -e

# Statusline Installation Script
# Deploys statusline.sh and statusline.conf to ~/.agents/statusline (canonical)
# and ~/.claude (for Claude Code compatibility).

COLOR_GREEN='\033[32m'
COLOR_RED='\033[31m'
COLOR_YELLOW='\033[33m'
COLOR_BLUE='\033[34m'
COLOR_RESET='\033[0m'

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Target directories:
# 1. ~/.agents/statusline (canonical, neutral, used by Antigravity CLI and others)
# 2. ~/.claude (kept in sync for Claude Code compatibility)
TARGET_DIRS=(
    "${AGENTS_STATUSLINE_DIR:-$HOME/.agents/statusline}"
    "${CLAUDE_DIR:-$HOME/.claude}"
)

DRY_RUN=0
USE_HARD=1

show_usage() {
    cat <<-EOF
	Usage: $0 [OPTIONS]

	Options:
	  (none)         Deploy statusline to ~/.agents/statusline and ~/.claude via hard links (default)
	  -d, --dry-run  Preview actions without modifying files
	  -s, --symlink  Use symbolic links instead of hard links
	  -v, --verify   Verify that deployed links match source files
	  -h, --help     Show this help message
	EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        -d|--dry-run) DRY_RUN=1; shift ;;
        -s|--symlink) USE_HARD=0; shift ;;
        -v|--verify)
            echo "Verifying statusline deployments..."
            failed=0
            for target_dir in "${TARGET_DIRS[@]}"; do
                echo "Checking $target_dir:"
                for file in statusline.sh statusline.conf; do
                    src="$SCRIPT_DIR/$file"
                    dest="$target_dir/$file"
                    if [[ ! -e "$dest" ]]; then
                        echo -e "  ${COLOR_RED}Missing:${COLOR_RESET} $dest"
                        failed=1
                    elif cmp -s "$src" "$dest"; then
                        echo -e "  ${COLOR_GREEN}OK:${COLOR_RESET} $dest matches source"
                    else
                        echo -e "  ${COLOR_RED}Mismatch:${COLOR_RESET} $dest differs from source"
                        failed=1
                    fi
                done
            done
            exit $failed
            ;;
        -h|--help) show_usage; exit 0 ;;
        *) echo "Unknown option: $1"; show_usage; exit 1 ;;
    esac
done

# Ensure executable bit on source statusline.sh
chmod +x "$SCRIPT_DIR/statusline.sh" 2>/dev/null || true

for target_dir in "${TARGET_DIRS[@]}"; do
    if [[ $DRY_RUN -eq 1 ]]; then
        echo -e "${COLOR_BLUE}[DRY RUN]${COLOR_RESET} mkdir -p \"$target_dir\""
    else
        mkdir -p "$target_dir"
    fi

    for file in statusline.sh statusline.conf; do
        src="$SCRIPT_DIR/$file"
        dest="$target_dir/$file"

        if [[ ! -f "$src" ]]; then
            echo -e "${COLOR_RED}Error:${COLOR_RESET} Source file not found: $src" >&2
            exit 1
        fi

        if [[ $DRY_RUN -eq 1 ]]; then
            if [[ $USE_HARD -eq 1 ]]; then
                echo -e "${COLOR_BLUE}[DRY RUN]${COLOR_RESET} ln -f \"$src\" \"$dest\""
            else
                echo -e "${COLOR_BLUE}[DRY RUN]${COLOR_RESET} ln -sf \"$src\" \"$dest\""
            fi
            continue
        fi

        # Remove existing destination if it's not the same inode
        if [[ -e "$dest" || -L "$dest" ]]; then
            rm -f "$dest"
        fi

        if [[ $USE_HARD -eq 1 ]]; then
            ln "$src" "$dest"
            echo -e "${COLOR_GREEN}Hard-linked:${COLOR_RESET} $dest -> $src"
        else
            ln -s "$src" "$dest"
            echo -e "${COLOR_GREEN}Symlinked:${COLOR_RESET} $dest -> $src"
        fi
    done

    if [[ $DRY_RUN -eq 0 ]]; then
        chmod +x "$target_dir/statusline.sh" 2>/dev/null || true
    fi
done

echo -e "${COLOR_GREEN}Statusline installation complete across all platforms.${COLOR_RESET}"
