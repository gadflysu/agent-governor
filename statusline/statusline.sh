#!/bin/bash

# Shared status line for Claude Code and Antigravity.
# Reads JSON from stdin; format differs slightly by product (see inline comments).
#
# Display symbols:
# ₵ - Context window usage percentage
# ₮ - Token count (input + output + cache)
# $ - Cost in USD (Claude only)
# ₳ - Active ratio (API time / total time, Claude only)
# v - CLI version
# ₴ - Agent state (Antigravity only)
# ₱ - Plan tier (Antigravity only)
# ₿ - Sandbox (Antigravity only)

# Read JSON input from stdin
input=$(cat)

# Batch-extract all fields in one jq call
session_id=$(echo "$input" | jq -r '.session_id // "unknown"')
# Keep the original display ID, but accept only filename-safe IDs for file access.
session_file_id=""
case "$session_id" in
    ""|*[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-]*) ;;
    *) session_file_id="$session_id" ;;
esac
if [ -n "$session_file_id" ]; then
    _tmp_dir="${TMPDIR:-/tmp}"
    _tmp_dir="${_tmp_dir%/}"
    printf '%s\n' "$input" > "${_tmp_dir:-/tmp}/statusline_${session_file_id}.json"
fi

_fields=()
while IFS= read -r _field; do
    _fields+=("$_field")
done < <(echo "$input" | jq -r '
    .model.display_name // "",
    .model.id // "",
    (.context_window.used_percentage // "" | tostring),
    (.context_window.context_window_size // "" | tostring),
    (.context_window.current_usage.input_tokens // "" | tostring),
    (.context_window.current_usage.output_tokens // "" | tostring),
    (.context_window.current_usage.cache_creation_input_tokens // "" | tostring),
    (.context_window.current_usage.cache_read_input_tokens // "" | tostring),
    .workspace.current_dir // "",
    .workspace.project_dir // "",
    .transcript_path // "",
    (.cost.total_cost_usd // "" | tostring),
    .version // "",
    (.cost.total_duration_ms // "" | tostring),
    (.cost.total_api_duration_ms // "" | tostring),
    .product // "",
    (.terminal_width // "" | tostring),
    .agent_state // "",
    (.sandbox.enabled // "" | tostring),
    .plan_tier // "",
    (.cost.total_lines_added // "" | tostring),
    (.cost.total_lines_removed // "" | tostring),
    (.effort.level // .model.effort // ""),
    (.thinking.enabled // "" | tostring),
    (.fast_mode // "" | tostring),
    (.session_name // .conversation_title // "")
')
model_name="${_fields[0]}"  model_id="${_fields[1]}"
used_pct_raw="${_fields[2]}" context_window_size="${_fields[3]}"
current_input_tokens="${_fields[4]}"  current_output_tokens="${_fields[5]}"
cache_creation_tokens="${_fields[6]}" cache_read_tokens="${_fields[7]}"
current_dir="${_fields[8]}"  project_dir="${_fields[9]}"  transcript_path="${_fields[10]}"
total_cost="${_fields[11]}"  cli_version="${_fields[12]}"
total_duration_ms="${_fields[13]}"  api_duration_ms="${_fields[14]}"
product="${_fields[15]}"  terminal_width="${_fields[16]}"
agent_state="${_fields[17]}"  sandbox_enabled="${_fields[18]}"  plan_tier="${_fields[19]}"
lines_added="${_fields[20]}"  lines_removed="${_fields[21]}"
effort_level="${_fields[22]}"  thinking_enabled="${_fields[23]}"
fast_mode="${_fields[24]}"  session_name="${_fields[25]}"

# Truncate used_pct to integer (Antigravity sends float like 22.47)
used_pct=${used_pct_raw:+$(printf '%.0f' "$used_pct_raw" 2>/dev/null || echo "$used_pct_raw")}
terminal_width=${terminal_width:-${COLUMNS:-80}}

# Load optional config strictly alongside script
MONTHLY_BUDGET=200
STACK_WITH_DEFAULT=false
_script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_conf="$_script_dir/statusline.conf"
[ -f "$_conf" ] && source "$_conf"

# CLI argument overrides (e.g. bash statusline.sh --stack-with-default)
for arg in "$@"; do
    case "$arg" in
        --stack-with-default|--stacked) STACK_WITH_DEFAULT=true ;;
        --no-stack-with-default)        STACK_WITH_DEFAULT=false ;;
    esac
done

# Build output
output=""

RESET_COLOR=$(printf '\033[0m')
DEFAULT_STYLE=$(printf '\033[22;23;35m')  # magenta; 22=normal intensity, 23=no italic
DIM_STYLE=$(printf '\033[2;23;35m')       # dim magenta for separators
RED_STYLE=$(printf '\033[23;31m')         # red for over-budget alert
GREEN_STYLE=$(printf '\033[22;23;32m')    # green for lines added
SEPARATOR="${DIM_STYLE}·${DEFAULT_STYLE}"

# Append a segment with separator if output is non-empty.
append_segment() { [[ -n $output ]] && output="${output} ${SEPARATOR} "; output="${output}$1"; }

# Format a number with k/m suffix.
fmt_tokens() {
    local n="$1"
    if (( n >= 1000000 )); then
        printf "%.1fm" "$(echo "scale=1; $n / 1000000" | bc -l)"
    elif (( n >= 1000 )); then
        printf "%dk" "$(( n / 1000 ))"
    else
        echo "$n"
    fi
}

# Returns number of days in the current month (cross-platform).
days_in_month() {
    if date --version >/dev/null 2>&1; then
        date -d "$(date +%Y-%m-01) +1 month -1 day" +%d 2>/dev/null
    else
        date -v1d -v+1m -v-1d +%d 2>/dev/null
    fi
}

# Populates globals: _g_daily_cost, _g_mtd_cost, _g_cost_source ("live"|"cache").
# Cache file: ~/.cache/ccusage  (6 lines: date, ts, daily, mtd, call_count, source)
# Refreshes when: new day | no data | >= 10 min elapsed | >= 10 calls
_g_daily_cost="" _g_mtd_cost="" _g_cost_source=""
load_cost_cache() {
    local cache_file="$HOME/.cache/ccusage"
    local today now
    today=$(date +%Y-%m-%d)
    now=$(date +%s)

    local cache_date cache_ts cached_cost cached_mtd call_count cache_source
    if [ -r "$cache_file" ]; then
        { read -r cache_date; read -r cache_ts; read -r cached_cost;
          read -r cached_mtd; read -r call_count; read -r cache_source; } < "$cache_file"
    fi
    call_count=$(( ${call_count:-0} + 1 ))

    if [ "$cache_date" != "$today" ] || [ -z "$cached_cost" ] || \
       [ $(( now - ${cache_ts:-0} )) -ge 600 ] || [ "$call_count" -ge 10 ]; then
        local fresh_json fresh_cost fresh_mtd
        if fresh_json=$(npx ccusage claude daily --since "$(date +%Y-%m-01)" --json 2>/dev/null); then
            read -r fresh_cost fresh_mtd < <(echo "$fresh_json" | python3 -c "
import sys, json
data = json.load(sys.stdin)
today = sys.argv[1]
daily = next((d['totalCost'] for d in data['daily'] if d['date'] == today), 0)
mtd = data['totals']['totalCost']
print(f'{daily:.2f} {mtd:.2f}')
" "$today" 2>/dev/null)
        fi
        if [ -n "$fresh_cost" ] && [ -n "$fresh_mtd" ]; then
            mkdir -p "$HOME/.cache"
            printf "%s\n%s\n%s\n%s\n%s\n%s\n" "$today" "$now" "$fresh_cost" "$fresh_mtd" "0" "live" > "$cache_file"
            _g_daily_cost="$fresh_cost" _g_mtd_cost="$fresh_mtd" _g_cost_source="live"
            return
        fi
    fi

    [ "$cache_date" = "$today" ] && [ -n "$cached_cost" ] && [ -n "$cached_mtd" ] || return
    printf "%s\n%s\n%s\n%s\n%s\n%s\n" "$cache_date" "${cache_ts:-$now}" "$cached_cost" "$cached_mtd" "$call_count" "cache" > "$cache_file"
    _g_daily_cost="$cached_cost" _g_mtd_cost="$cached_mtd" _g_cost_source="cache"
}

add_context() {
    [ -z "$used_pct" ] && return
    local pct_color=""
    (( used_pct >= 70 )) && pct_color=$(printf '\033[31m') || \
    (( used_pct >= 30 )) && pct_color=$(printf '\033[33m')
    local size_display=""
    if [ -n "$context_window_size" ]; then
        if (( context_window_size >= 1000000 )); then
            size_display="${DIM_STYLE} ($(( context_window_size / 1000000 ))m)${DEFAULT_STYLE}"
        else
            size_display="${DIM_STYLE} ($(( context_window_size / 1000 ))k)${DEFAULT_STYLE}"
        fi
    fi
    append_segment "₵ ${pct_color}${used_pct}%${DEFAULT_STYLE}${size_display}"
}

add_tokens() {
    [[ -z "$current_input_tokens" || -z "$current_output_tokens" ||
       -z "$cache_creation_tokens" || -z "$cache_read_tokens" ]] && return

    local total_tokens=$(( current_input_tokens + current_output_tokens + cache_creation_tokens + cache_read_tokens ))
    local used_display
    used_display=$(fmt_tokens "$total_tokens")

    local cache_pct_display=""
    if (( total_tokens > 0 )); then
        local cached=$(( cache_creation_tokens + cache_read_tokens ))
        cache_pct_display="$(echo "scale=1; $cached * 100 / $total_tokens" | bc -l 2>/dev/null || echo "0")% cached"
    fi

    local turns_display=""
    if [ -n "$transcript_path" ] && [ -f "$transcript_path" ]; then
        local turns
        if [ "$product" = "antigravity" ]; then
            turns=$(grep -c '"type":"USER_INPUT"' "$transcript_path" 2>/dev/null || echo "0")
        else
            turns=$(jq -r 'select(.type == "user" and (.message.content | type) == "string")' "$transcript_path" 2>/dev/null | grep -c '^{' || echo "0")
        fi
        turns=$(echo "$turns" | tr -d ' ')
        [ "$turns" -gt 0 ] 2>/dev/null && turns_display="${turns} turns"
    fi

    local meta=""
    [ -n "$cache_pct_display" ] && meta="$cache_pct_display"
    [ -n "$turns_display" ]     && meta="${meta:+$meta, }$turns_display"
    [ -n "$meta" ]              && meta="${DIM_STYLE} (${meta})${DEFAULT_STYLE}"

    append_segment "₮ ${used_display}${meta}"
}

add_cost() {
    [ -z "$total_cost" ] && return
    local cost_info="\$ $(printf '%.2f' "$total_cost")"

    load_cost_cache
    local daily_cost="$_g_daily_cost" mtd_cost="${_g_mtd_cost:-$_g_daily_cost}"

    if [ -n "$daily_cost" ] && awk "BEGIN{exit !($daily_cost > 0)}"; then
        local n m threshold
        n=$(date +%-d); m=$(days_in_month); m=${m:-30}
        threshold=$(awk "BEGIN{printf \"%.2f\", ${MONTHLY_BUDGET}/$m*$n}")
        local COLOR_STYLE DIM
        awk "BEGIN{exit !($mtd_cost > $threshold)}" && COLOR_STYLE="$RED_STYLE" || COLOR_STYLE=""
        [ "$_g_cost_source" = "live" ] && DIM="" || DIM=$(printf '\033[2m')
        cost_info="${cost_info} ${DIM}${COLOR_STYLE}(\$${daily_cost} today)${DEFAULT_STYLE}"
    fi
    append_segment "$cost_info"
}

add_version() {
    [ -n "$cli_version" ] && append_segment "v${cli_version}"
}

add_active_ratio() {
    [ -z "$total_duration_ms" ] || [ -z "$api_duration_ms" ] && return
    (( total_duration_ms <= 0 )) && return
    local ratio
    ratio=$(echo "scale=1; $api_duration_ms * 100 / $total_duration_ms" | bc -l 2>/dev/null || echo "0")
    append_segment "₳ ${ratio}%"
}

# Format a directory path: replace ~, bold basename
format_dir() {
    local display
    display=$(echo "$1" | sed "s|^$HOME|~|")
    local dir_name base_name
    dir_name=$(dirname "$display"); base_name=$(basename "$display")
    local BOLD_STYLE; BOLD_STYLE=$(printf '\033[1;23;35m')
    [ "$dir_name" = "." ] && echo "${BOLD_STYLE}${base_name}${DEFAULT_STYLE}" \
                          || echo "${dir_name}/${BOLD_STYLE}${base_name}${DEFAULT_STYLE}"
}

add_directory() {
    [ -z "$current_dir" ] && return
    local seg; seg="$(format_dir "$current_dir")"
    if [ -n "$project_dir" ] && [ "$project_dir" != "$current_dir" ]; then
        seg="${seg} [$(format_dir "$project_dir")]"
    fi
    append_segment "$seg"
}

strip_prefixes() {
    local id="$1"
    local prefixes=("arn:aws:bedrock:" "global." "anthropic." "claude-")
    for prefix in "${prefixes[@]}"; do id="${id#"$prefix"}"; done
    id="${id//4-6/4.x}"
    echo "$id"
}

truncate_id() {
    local id="$1"
    local max_len=$(( terminal_width / 3 ))
    (( max_len < 20 )) && max_len=20
    (( max_len > 40 )) && max_len=40
    if [ ${#id} -gt $max_len ]; then
        local tail_len=$(( max_len / 2 ))
        local head_len=$(( max_len - tail_len - 1 ))
        echo "${id:0:$head_len}…${id: -$tail_len}"
    else
        echo "$id"
    fi
}

# Function to add git info (inspired by p10k vcs segment)
# Displays: branch[:remote] [wip] [<behind] [>ahead] [*stashes] [action] [~conflicts] [+staged] [!unstaged] [?untracked]
# Uses `git status --porcelain=v2 --branch` as a single call to get branch, ahead/behind, and file statuses.
# Falls back to separate calls only for: stash count (no porcelain v2 equivalent), action state (filesystem check),
# tag/commit (detached HEAD), and wip (commit summary).
add_git_info() {
    local gd="${current_dir:-.}"
    local porcelain
    porcelain=$(git -C "$gd" status --porcelain=v2 --branch 2>/dev/null) || return
    [[ -n $output ]] && output="${output} ${SEPARATOR} "

    local branch="" remote_branch="" ahead=0 behind=0 commit=""
    local staged=0 unstaged=0 untracked=0 conflicts=0
    while IFS= read -r line; do
        case "$line" in
            "# branch.head "*)   branch="${line#'# branch.head '}" ;;
            "# branch.upstream "*) remote_branch="${line#'# branch.upstream '}" ;;
            "# branch.ab "*)
                local ab="${line#'# branch.ab '}"
                read ahead behind <<< "${ab//[+ -]/ }" ;;
            "# branch.oid "*)    commit="${line#'# branch.oid '}" ;;
            "#"|"") ;;
            "?"*) (( untracked++ )) ;;
            "u"*) (( conflicts++ )) ;;
            "1"*|"2"*)
                local xy="${line:2:2}"
                [ "${xy:0:1}" != "." ] && (( staged++ ))
                [ "${xy:1:1}" != "." ] && (( unstaged++ )) ;;
        esac
    done <<< "$porcelain"

    local ref_label
    if [ "$branch" = "(detached)" ]; then
        local tag; tag=$(git -C "$gd" describe --exact-match --tags HEAD 2>/dev/null)
        [ -n "$tag" ] && ref_label="#${tag}" || ref_label="@${commit:0:8}"
    else
        ref_label="${branch}"
        if [ -n "$remote_branch" ]; then
            local remote_short="${remote_branch#*/}"
            [ "$remote_short" != "$branch" ] && ref_label="${ref_label}:${remote_short}"
        fi
    fi

    local res="${ref_label}"

    local commit_summary
    commit_summary=$(git -C "$gd" log -1 --pretty=%s 2>/dev/null)
    echo "$commit_summary" | grep -qiE '(^|[^[:alnum:]])wip([^[:alnum:]]|$)' && res="${res} wip"

    if [ -n "$remote_branch" ]; then
        (( behind > 0 )) && res="${res} <${behind}"
        (( ahead  > 0 && behind == 0 )) && res="${res} "
        (( ahead  > 0 )) && res="${res}>${ahead}"
    fi

    local stash_count
    stash_count=$(git -C "$gd" stash list 2>/dev/null | wc -l | tr -d ' ')
    (( stash_count > 0 )) && res="${res} *${stash_count}"

    local git_dir action=""
    git_dir=$(git -C "$gd" rev-parse --absolute-git-dir 2>/dev/null)
    if [ -n "$git_dir" ]; then
        if   [ -f "${git_dir}/MERGE_HEAD" ];                                       then action="merge"
        elif [ -d "${git_dir}/rebase-merge" ] || [ -d "${git_dir}/rebase-apply" ]; then action="rebase"
        elif [ -f "${git_dir}/CHERRY_PICK_HEAD" ];                                 then action="cherry-pick"
        elif [ -f "${git_dir}/BISECT_LOG" ];                                       then action="bisect"
        fi
    fi
    [ -n "$action" ] && res="${res} ${action}"

    (( conflicts > 0 )) && res="${res} ~${conflicts}"
    (( staged    > 0 )) && res="${res} +${staged}"
    (( unstaged  > 0 )) && res="${res} !${unstaged}"
    (( untracked > 0 )) && res="${res} ?${untracked}"

    output="${output}${res}"
}

add_changes() {
    local added="${lines_added:-0}" removed="${lines_removed:-0}"
    (( added > 0 || removed > 0 )) || return
    append_segment "${GREEN_STYLE}+${added}${DEFAULT_STYLE} ${RED_STYLE}-${removed}${DEFAULT_STYLE}"
}

add_model() {
    # If stacking with default statusline (e.g. agy native bar already shows model), skip model segment
    [ "$STACK_WITH_DEFAULT" = "true" ] && return
    local label=""
    if [ -n "$model_name" ]; then
        label=$(strip_prefixes "$model_name")
        [ "$model_name" = "$model_id" ] && label=$(truncate_id "$label")
    elif [ -n "$model_id" ]; then
        label="($(truncate_id "$(strip_prefixes "$model_id")"))"
    fi
    [ -z "$label" ] && return
    local meta=""
    shopt -s nocasematch
    if [ -n "$effort_level" ] && [[ ! "$label" =~ \(${effort_level}\) ]]; then
        meta="${effort_level}"
    fi
    if [ "$thinking_enabled" = "true" ] && [[ ! "$label" =~ \(thinking\) ]]; then
        meta="${meta:+$meta, }thinking"
    fi
    shopt -u nocasematch
    if [ "$fast_mode" = "true" ]; then
        local BOLD_STYLE; BOLD_STYLE=$(printf '\033[1;35m')
        label="${label} ${BOLD_STYLE}fast${DEFAULT_STYLE}"
    fi
    [ -n "$meta" ] && label="${label}${DIM_STYLE} (${meta})${DEFAULT_STYLE}"
    append_segment "$label"
}

add_session_id() {
    [ -z "$session_id" ] || [ "$session_id" = "unknown" ] && return
    local name="$session_name"
    if [ -z "$name" ] && [ -n "$session_file_id" ]; then
        local pbtxt="$HOME/.gemini/antigravity-cli/annotations/${session_file_id}.pbtxt"
        if [ -f "$pbtxt" ]; then
            local fallback_name
            fallback_name=$(sed -n 's/^title:[[:space:]]*"\(.*\)"[[:space:]]*$/\1/p' "$pbtxt" 2>/dev/null | sed 's/\\"/"/g')
            [ -n "$fallback_name" ] && name="${fallback_name}*"
        fi
    fi
    if [ -n "$name" ]; then
        append_segment "${name}${DIM_STYLE} (${session_id})${DEFAULT_STYLE}"
    else
        append_segment "${DIM_STYLE}(${session_id})${DEFAULT_STYLE}"
    fi
}

add_agent_state() {
    [ -n "$agent_state" ] && append_segment "₴ ${agent_state}"
}

add_plan_tier() {
    [ -n "$plan_tier" ] && append_segment "₱ ${plan_tier}"
}

add_sandbox() {
    [ -z "$sandbox_enabled" ] && return
    [ "$sandbox_enabled" = "true" ] && append_segment "₿ on" || append_segment "₿ off"
}

# Build status line components
add_context
add_git_info
add_changes
add_directory
add_model
add_cost
add_tokens
add_active_ratio
add_plan_tier
add_sandbox
add_version
add_agent_state
add_session_id

# Print the result with color
printf "${DEFAULT_STYLE}%s${RESET_COLOR}\n" "$output"
