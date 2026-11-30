#!/usr/bin/env bash
# Vercel Ignored Build Step: zero skips; one builds. This is a dormant preview
# utility, not a production deployment or a serverless runtime unlock.
set -uo pipefail

build() { printf '[ignore-build] %s; BUILD\n' "$1"; exit 1; }
[[ "${VERCEL_ENV:-}" == preview ]] || build 'not an explicit preview'
[[ "${FORCE_VERCEL_BUILD:-0}" != 1 && "${VERCEL_GIT_COMMIT_MESSAGE:-}" != *'[force-build]'* ]] || build 'forced build'

previous="${VERCEL_GIT_PREVIOUS_SHA:-}"
current="${VERCEL_GIT_COMMIT_SHA:-}"
[[ "$previous" =~ ^[a-fA-F0-9]{40}$ && "$current" =~ ^[a-fA-F0-9]{40}$ ]] || build 'missing or invalid commit identity'
[[ "$previous" != "$current" ]] || build 'same commit or manual redeploy'
head_sha="$(git rev-parse --verify HEAD 2>/dev/null)" || build 'cannot resolve checkout'
[[ "$head_sha" == "$current" ]] || build 'checkout does not match deployment SHA'
shallow="$(git rev-parse --is-shallow-repository 2>/dev/null)" || build 'cannot verify history'
[[ "$shallow" == false ]] || build 'shallow history'
git cat-file -e "$previous^{commit}" 2>/dev/null || build 'previous commit unavailable'
git merge-base --is-ancestor "$previous" "$current" 2>/dev/null || build 'history diverged or unavailable'

changed="$(mktemp)" || build 'cannot create diff file'
trap 'rm -f -- "$changed"' EXIT
git diff --name-only --no-renames -z "$previous" "$current" -- > "$changed" || build 'diff failed'
[[ -s "$changed" ]] || build 'empty diff is ambiguous'
# Positive allowlist only. A new file, script, config, asset, or unusual path
# outside these non-runtime docs must build. No rename detection hides a
# source path being moved out of a runtime directory.
while IFS= read -r -d '' path; do
  case "$path" in
    README.md|docs/*.md) ;;
    *) build 'non-documentation path changed' ;;
  esac
done < "$changed"
printf '[ignore-build] verified documentation-only preview diff; SKIP\n'
exit 0
