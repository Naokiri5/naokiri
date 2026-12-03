#!/bin/sh
# Vercel Ignored Build Step: zero skips; one builds. Preview-only, never a runtime unlock.
# Deliberately preserve the documentation-only allowlist and force manual/same-SHA builds.
set -eu

build() { printf '[ignore-build] %s; BUILD\n' "$1"; exit 1; }
# ADR-INFRA-001: exactly one Vercel project (`miaai`) deploys this repository. Any other project linked to it
# (the duplicate `naokiri` and `naokiri-server` projects) skips every build, production included. Unset outside
# Vercel, where the checks below apply unchanged.
CANONICAL_VERCEL_PROJECT_ID=prj_YnPVepdFnnHUolsD53vIxx0NjoKa
if [ -n "${VERCEL_PROJECT_ID:-}" ] && [ "$VERCEL_PROJECT_ID" != "$CANONICAL_VERCEL_PROJECT_ID" ]; then
  printf '[ignore-build] non-canonical Vercel project %s; SKIP\n' "$VERCEL_PROJECT_ID"
  exit 0
fi
[ "${VERCEL_ENV:-}" = preview ] || build 'not an explicit preview'
[ "${FORCE_VERCEL_BUILD:-0}" != 1 ] || build 'forced build'
case "${VERCEL_GIT_COMMIT_MESSAGE:-}" in *'[force-build]'*) build 'forced build';; esac

previous="${VERCEL_GIT_PREVIOUS_SHA:-}"
current="${VERCEL_GIT_COMMIT_SHA:-}"
valid_sha() {
  [ "${#1}" -eq 40 ] || return 1
  case "$1" in *[!0123456789abcdefABCDEF]*) return 1;; esac
}
valid_sha "$previous" && valid_sha "$current" || build 'missing or invalid commit identity'
[ "$previous" != "$current" ] || build 'same commit or manual redeploy'
root="$(git rev-parse --show-toplevel 2>/dev/null)" || build 'cannot resolve checkout root'
[ -n "$root" ] && cd "$root" || build 'cannot enter checkout root'
head_sha="$(git rev-parse --verify HEAD 2>/dev/null)" || build 'cannot resolve checkout'
[ "$head_sha" = "$current" ] || build 'checkout does not match deployment SHA'
shallow="$(git rev-parse --is-shallow-repository 2>/dev/null)" || build 'cannot verify history'
[ "$shallow" = false ] || build 'shallow history'
git cat-file -e "$previous^{commit}" 2>/dev/null || build 'previous commit unavailable'
git merge-base --is-ancestor "$previous" "$current" 2>/dev/null || build 'history diverged or unavailable'

# Use Git pathspecs instead of splitting filenames in a shell. Exclusions represent only
# the existing non-runtime documentation allowlist. Disabling rename detection ensures
# both sides of a move are checked. Explicitly distinguish differences from command errors.
if git diff --quiet --no-renames --no-ext-diff --no-textconv "$previous" "$current" --; then
  build 'empty diff is ambiguous'
else
  status=$?
  [ "$status" -eq 1 ] || build 'diff failed'
fi
if git diff --quiet --no-renames --no-ext-diff --no-textconv "$previous" "$current" -- . ':(exclude,top,literal)README.md' ':(exclude,top,glob)docs/**/*.md'; then
  printf '[ignore-build] verified documentation-only preview diff; SKIP\n'
  exit 0
fi
build 'non-documentation change or diff failed'
