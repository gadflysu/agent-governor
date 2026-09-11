#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <external-agents.md>" >&2
  exit 1
fi
EXTERNAL="$1"
REPO_ROOT="$(git rev-parse --show-toplevel)"
REPO_FILE="${REPO_ROOT}/AGENTS.md"

if [[ ! -f "$EXTERNAL" ]]; then
  echo "ERROR: $EXTERNAL not found" >&2
  exit 1
fi
if [[ ! -f "$REPO_FILE" ]]; then
  echo "ERROR: $REPO_FILE not found" >&2
  exit 1
fi

# 1. Quick identity check
if diff -q "$EXTERNAL" "$REPO_FILE" >/dev/null 2>&1; then
  echo "IDENTICAL: $EXTERNAL matches current HEAD"
  exit 0
fi

# 2. Walk git history to find the matching commit (newest first)
COMMITS=($(git log --format='%H' -- AGENTS.md))
TOTAL=${#COMMITS[@]}
MATCHED=-1
SIMILAR_COMMIT=""
SIMILAR_SCORE=0

for i in "${!COMMITS[@]}"; do
  COMMIT="${COMMITS[$i]}"
  GIT_CONTENT=$(git show "${COMMIT}:AGENTS.md" 2>/dev/null) || continue
  if diff -q <(echo "$GIT_CONTENT") "$EXTERNAL" >/dev/null 2>&1; then
    MATCHED=$i
    break
  fi
  # Track best similarity for fallback (simple line-count overlap)
  COMMON=$(diff <(echo "$GIT_CONTENT") "$EXTERNAL" | grep -c '^[^<>-]' || true)
  if (( COMMON > SIMILAR_SCORE )); then
    SIMILAR_SCORE=$COMMON
    SIMILAR_COMMIT="$COMMIT"
  fi
done

if (( MATCHED >= 0 )); then
  BEHIND=$MATCHED
  SHORT=$(git rev-parse --short "${COMMITS[$MATCHED]}")
  MSG=$(git log -1 --format='%s' "${COMMITS[$MATCHED]}")
  echo "MATCH FOUND: HEAD~${BEHIND} (${SHORT}) — ${MSG}"
  echo " 落后 ${BEHIND} 个 commit"
  exit 0
fi

# 3. No exact match — show icdiff against most similar version
echo "NO EXACT MATCH in ${TOTAL} commits."
SHORT=$(git rev-parse --short "$SIMILAR_COMMIT")
MSG=$(git log -1 --format='%s' "$SIMILAR_COMMIT")
echo "Most similar: ${SHORT} — ${MSG}"
echo "--- icdiff: external (left) vs repo HEAD (right) ---"
icdiff "$EXTERNAL" "$REPO_FILE" || true
