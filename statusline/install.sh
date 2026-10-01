#!/usr/bin/env bash
set -e

# Statusline Installation Script
# Deploys statusline.sh and statusline.conf to ~/.claude/

COLOR_GREEN='\033[32m'
COLOR_RED='\033[31m'
COLOR_YELLOW='\033[33m'
COLOR_BLUE='\033[34m'
COLOR_RESET='\033[0m'

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${CLAUDE_HOME:-$HOME/.claude}"

DRY_RUN=0
USE_HARD=1

show_usage() {
    cat <<-EOF
	Usage: $0 [OPTIONS]

	Options:
	  (none)         Deploy statusline to ~/.claude/ via hard links (default)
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
            echo "Verifying statusline deployment..."
            failed=0
            for file in statusline.sh statusline.conf; do
                src="$SCRIPT_DIR/$file"
                dest="$TARGET_DIR/$file"
                if [[ ! -e "$dest" ]]; then
                    echo -e "${COLOR_RED}Missing:${COLOR_RESET} $dest"
                    failed=1
                elif cmp -s "$src" "$dest"; then
                    echo -e "${COLOR_GREEN}OK:${COLOR_RESET} $dest matches $src"
                else
                    echo -e "${COLOR_RED}Mismatch:${COLOR_RESET} $dest differs from $src"
                    failed=1
                fi
            done
            exit $failed
            ;;
        -h|--help) show_usage; exit 0 ;;
        *) echo "Unknown option: $1"; show_usage; exit 1 ;;
    esac
done

# Ensure executable bit on source statusline.sh
chmod +x "$SCRIPT_DIR/statusline.sh" 2>/dev/null || true

mkdir -p "$TARGET_DIR"

for file in statusline.sh statusline.conf; do
    src="$SCRIPT_DIR/$file"
    dest="$TARGET_DIR/$file"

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

chmod +x "$TARGET_DIR/statusline.sh" 2>/dev/null || true
echo -e "${COLOR_GREEN}Statusline installation complete.${COLOR_RESET}"
