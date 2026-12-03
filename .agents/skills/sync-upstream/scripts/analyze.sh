#!/usr/bin/env bash
# Analyze how this fork diverges from the latest upstream Paseo release.
# Read-only apart from adding the upstream remote and fetching it. Upstream tags go to
# refs/upstream-tags/* so they never collide with this fork's own tags.
#
# Usage:
#   analyze.sh            report: latest upstream release, last synced release, new commits, conflicts, guard hits
#   analyze.sh --verify   check guard.txt against HEAD (exit 1 on violation, 3 if the list is empty)
#
# Env: UPSTREAM_REMOTE (default upstream), UPSTREAM_URL, UPSTREAM_SLUG (default getpaseo/paseo),
#      UPSTREAM_BRANCH (default main), SYNC_GUARD_FILE (default ../guard.txt, for testing)
set -euo pipefail

UPSTREAM_REMOTE="${UPSTREAM_REMOTE:-upstream}"
UPSTREAM_SLUG="${UPSTREAM_SLUG:-getpaseo/paseo}"
UPSTREAM_URL="${UPSTREAM_URL:-https://github.com/$UPSTREAM_SLUG.git}"
UPSTREAM_BRANCH="${UPSTREAM_BRANCH:-main}"
TAG_NS="refs/upstream-tags"
STABLE_TAG_RE='^v[0-9]+\.[0-9]+\.[0-9]+$'

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
GUARD_FILE="${SYNC_GUARD_FILE:-$SCRIPT_DIR/../guard.txt}"
ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

# Files that legitimately mention the removed capability.
GREP_EXCLUDES=(":(exclude).agents/skills/sync-upstream" ":(exclude)Revision.md" ":(exclude)CLAUDE.md" ":(exclude)AGENTS.md")

mode=analyze
while [ $# -gt 0 ]; do
  case "$1" in
    --verify) mode=verify ;;
    -h | --help)
      sed -n '2,12p' "$0"
      exit 0
      ;;
    *)
      echo "unknown argument: $1 (syncs only target the latest upstream release)" >&2
      exit 2
      ;;
  esac
  shift
done

# Prints active guard entries as "kind<TAB>value".
guard_entries() {
  [ -f "$GUARD_FILE" ] || return 0
  grep -vE '^[[:space:]]*(#|$)' "$GUARD_FILE" | while IFS= read -r line; do
    kind="$(printf '%s' "${line%%:*}" | tr -d '[:space:]')"
    value="${line#*:}"
    value="$(printf '%s' "$value" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    printf '%s\t%s\n' "$kind" "$value"
  done
}

count_guard_entries() {
  guard_entries | grep -c . || true
}

verify() {
  local n fail kind value hits
  n="$(count_guard_entries)"
  if [ "$n" -eq 0 ]; then
    echo "guard.txt has no active entries. Fill it from the removal commits before syncing." >&2
    exit 3
  fi
  fail=0
  while IFS="$(printf '\t')" read -r kind value; do
    case "$kind" in
      absent)
        hits="$(git ls-files -- "$value")"
        if [ -n "$hits" ]; then
          echo "FAIL absent:$value still exists:"
          printf '%s\n' "$hits" | sed 's/^/  /'
          fail=1
        else
          echo "ok   absent:$value"
        fi
        ;;
      grep)
        hits="$(git grep -nIE -e "$value" -- . "${GREP_EXCLUDES[@]}" || true)"
        if [ -n "$hits" ]; then
          echo "FAIL grep:$value matches:"
          printf '%s\n' "$hits" | head -50 | sed 's/^/  /'
          fail=1
        else
          echo "ok   grep:$value"
        fi
        ;;
      watch) echo "info watch:$value (review by hand)" ;;
      *)
        echo "FAIL unknown guard kind '$kind' in guard.txt"
        fail=1
        ;;
    esac
  done < <(guard_entries)
  if [ "$fail" -ne 0 ]; then
    echo
    echo "Guard verification failed: remote control surface is present."
    exit 1
  fi
  echo
  echo "Guard verification passed ($n entries)."
}

if [ "$mode" = verify ]; then
  verify
  exit 0
fi

# ---------- analyze ----------

section() { printf '\n## %s\n\n' "$1"; }
by_area() { awk -F/ '{ if ($1 == "packages" && NF > 2) print $1 "/" $2; else if (NF > 1) print $1 "/"; else print $1 }' | sort | uniq -c | sort -rn; }
pkg_version() { git show "$1:package.json" 2>/dev/null | sed -n 's/^  "version": "\(.*\)",*$/\1/p' | head -1; }
stable_tags() { grep -E "$STABLE_TAG_RE" | sort -V; }
version_gt() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -1)" = "$1" ]; }
describe() { git log -1 --date=short --format='%h %ad %s' "$1"; }

echo "# Upstream sync report"
echo
echo "Generated: $(date '+%Y-%m-%d %H:%M %Z')"
echo "Fork HEAD: $(git rev-parse --short HEAD) on $(git rev-parse --abbrev-ref HEAD)"

dirty="$(git status --porcelain | wc -l | tr -d ' ')"
if [ "$dirty" != 0 ]; then
  echo
  echo "WARNING: working tree has $dirty uncommitted change(s). Commit or stash before merging."
fi

if ! git remote get-url "$UPSTREAM_REMOTE" >/dev/null 2>&1; then
  git remote add "$UPSTREAM_REMOTE" "$UPSTREAM_URL"
  echo "Added remote $UPSTREAM_REMOTE -> $UPSTREAM_URL"
fi
git fetch --quiet --no-tags "$UPSTREAM_REMOTE" \
  "+refs/heads/$UPSTREAM_BRANCH:refs/remotes/$UPSTREAM_REMOTE/$UPSTREAM_BRANCH" \
  "+refs/tags/v*:$TAG_NS/v*"

# The latest release: GitHub's "Latest release" when gh is available, else the highest stable tag.
highest="$(git for-each-ref --format='%(refname:strip=2)' "$TAG_NS/v*" | stable_tags | tail -1)"
latest=""
latest_source=""
if command -v gh >/dev/null 2>&1; then
  latest="$(gh api "repos/$UPSTREAM_SLUG/releases/latest" --jq .tag_name 2>/dev/null || true)"
  latest_source="GitHub latest release"
fi
if [ -z "$latest" ]; then
  latest="$highest"
  latest_source="highest stable tag (gh unavailable)"
fi
if [ -z "$latest" ]; then
  echo "ERROR: no stable upstream release tag found." >&2
  exit 1
fi
if ! printf '%s\n' "$latest" | grep -qE "$STABLE_TAG_RE"; then
  echo "ERROR: latest release $latest is not a stable vX.Y.Z tag. Refusing to sync." >&2
  exit 1
fi
if ! up="$(git rev-parse --verify --quiet "$TAG_NS/$latest^{commit}")"; then
  echo "ERROR: tag $latest was not fetched from $UPSTREAM_REMOTE." >&2
  exit 1
fi

# The last synced release is the newest upstream stable tag already merged into HEAD.
# Release tags live on release branches, not on upstream main, so the merge-base is not the sync point.
synced="$(git for-each-ref --merged HEAD --format='%(refname:strip=2)' "$TAG_NS/v*" | stable_tags | tail -1)"

recorded=""
if [ -f Revision.md ]; then
  recorded="$(grep -oE 'Upstream: [^@[:space:]]+@v[0-9][^[:space:])]*' Revision.md | head -1 | sed 's/.*@//' || true)"
fi

section "Sync point"
echo "- Latest upstream release: $latest ($latest_source): $(describe "$up")"
if [ "$highest" != "$latest" ]; then
  echo "  - NOTE: the highest stable tag is $highest. The sync still targets the latest release, $latest."
fi
if [ -n "$synced" ]; then
  echo "- Last synced release (merged into HEAD): $synced: $(describe "$TAG_NS/$synced")"
else
  base="$(git merge-base HEAD "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH" 2>/dev/null || true)"
  echo "- Last synced release: none. HEAD has not merged an upstream release tag yet."
  if [ -n "$base" ]; then
    echo "  - HEAD is based on upstream $UPSTREAM_BRANCH at $(describe "$base")"
  fi
fi
echo "- Version: $(pkg_version HEAD) (HEAD) -> $(pkg_version "$up") ($latest)"
if [ -z "$recorded" ]; then
  echo "- Revision.md: no Upstream: release record yet."
elif [ "$recorded" = "$synced" ]; then
  echo "- Revision.md agrees: last recorded sync is $recorded."
else
  echo "- WARNING: Revision.md records $recorded but the newest release merged into HEAD is ${synced:-none}. Trust the merged tag."
fi

if git merge-base --is-ancestor "$up" HEAD; then
  echo
  echo "Already synced to the latest release $latest. Nothing to sync."
  exit 0
fi
if [ -n "$synced" ] && version_gt "$synced" "$latest"; then
  echo
  echo "ERROR: the last synced release $synced is newer than the latest release $latest. Refusing to go backwards." >&2
  exit 1
fi

range="HEAD...$up"
new_count="$(git rev-list --count --no-merges --cherry-pick --right-only "$range")"
new_files="$(git log --no-merges --cherry-pick --right-only --format= --name-only "$range" | sed '/^$/d' | sort -u)"

section "New upstream commits in $latest ($new_count, patch-equivalent commits already in HEAD excluded)"
if [ "$new_count" -eq 0 ]; then
  echo "None. Every change in $latest is already in HEAD. Merging only records $latest as the sync point."
else
  git log --no-merges --cherry-pick --right-only --date=short --format='- %h %ad %s' "$range"
fi

if [ -n "$new_files" ]; then
  section "Files touched by the new commits, by area"
  printf '%s\n' "$new_files" | by_area | sed 's/^/    /'

  section "Notable upstream changes"
  for label_re in "package-lock.json:^package-lock\.json$" "package.json:^package\.json$" \
    "packages/*/package.json:^packages/[^/]+/package\.json$" "packages/protocol:^packages/protocol/" "docs:^docs/"; do
    label="${label_re%%:*}"
    re="${label_re#*:}"
    n="$(printf '%s\n' "$new_files" | grep -cE "$re" || true)"
    [ "$n" -eq 0 ] || echo "- $label: $n file(s)"
  done
  docs_changed="$(printf '%s\n' "$new_files" | grep -E '^docs/' || true)"
  if [ -n "$docs_changed" ]; then
    echo
    echo "Docs touched:"
    printf '%s\n' "$docs_changed" | sed 's/^/    /'
  fi
fi

fork_log() { git log --no-merges "$@" HEAD --not --remotes="$UPSTREAM_REMOTE" --glob="$TAG_NS/*"; }
section "Fork-only commits ($(fork_log --format=%h | grep -c . || true))"
fork_log --date=short --format='- %h %ad %s'
fork_files="$(fork_log --format= --name-only | sed '/^$/d' | sort -u)"

section "Files changed by both the fork and the new upstream commits"
both="$(comm -12 <(printf '%s\n' "$fork_files") <(printf '%s\n' "$new_files") | sed '/^$/d')"
if [ -n "$both" ]; then printf '%s\n' "$both" | sed 's/^/- /'; else echo "none"; fi

section "Merge simulation (HEAD + $latest)"
if sim="$(git merge-tree --write-tree --name-only --no-messages HEAD "$up" 2>&1)"; then
  echo "Clean merge: no conflicts."
else
  status=$?
  if [ "$status" -eq 1 ]; then
    echo "Conflicting files:"
    printf '%s\n' "$sim" | tail -n +2 | sed '/^$/d' | sed 's/^/- /'
  else
    echo "merge-tree failed (exit $status):"
    printf '%s\n' "$sim" | sed 's/^/    /'
  fi
fi

section "Guard hits (remote control surface touched by the new commits)"
if [ "$(count_guard_entries)" -eq 0 ]; then
  echo "guard.txt has no active entries. Guard hits cannot be detected."
else
  any=0
  while IFS="$(printf '\t')" read -r kind value; do
    case "$kind" in
      absent | watch)
        hits="$(git log --no-merges --cherry-pick --right-only --format='%h %s' --name-status "$range" -- "$value" | sed '/^$/d')"
        ;;
      grep)
        hits="$(git log --no-merges --cherry-pick --right-only --format='%h %s' --name-only -G"$value" "$range" -- . "${GREP_EXCLUDES[@]}" | sed '/^$/d')"
        ;;
      *) hits="" ;;
    esac
    if [ -n "$hits" ]; then
      any=1
      echo "### $kind:$value"
      printf '%s\n' "$hits" | sed 's/^/    /'
      echo
    fi
  done < <(guard_entries)
  [ "$any" -eq 1 ] || echo "none"
fi
