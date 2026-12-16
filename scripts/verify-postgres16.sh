#!/usr/bin/env bash
set -euo pipefail
# Dedicated ephemeral loopback fixture only; never inherit generic database or provider variables.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
[[ $# == 0 ]] || { echo "Usage: npm run test:pg16" >&2; exit 2; }
[[ -n "${MIA_TEST_POSTGRES_URL:-}" ]] || { echo "PostgreSQL 16 rehearsal requires MIA_TEST_POSTGRES_URL (isolated loopback CI fixture)" >&2; exit 2; }
HEAD_SHA="$(git rev-parse HEAD)"
[[ -z "${EXPECTED_SHA:-}" || "$HEAD_SHA" == "$EXPECTED_SHA" ]] || { echo "Unexpected tested commit" >&2; exit 1; }
[[ -z "$(git status --porcelain --untracked-files=all)" ]] || { echo "Worktree changes: commit or stash before verification" >&2; exit 1; }
umask 077
WORK="$(mktemp -d "${RUNNER_TEMP:-/tmp}/mia-pg16-verify.XXXXXXXX")"
mkdir -p "$WORK/data" "$WORK/home" "$WORK/tmp" "$WORK/logs"
cleanup() {
  local status=$?
  trap - EXIT
  rm -rf -- "$WORK/data" "$WORK/home" "$WORK/tmp"
  printf 'PostgreSQL rehearsal reports (exit %s): %s/logs\n' "$status" "$WORK" >&2
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
run_isolated() {
  env -i PATH="$PATH" HOME="$WORK/home" TMPDIR="$WORK/tmp" CI=true TZ=UTC MIA_OFFLINE=1 \
    MIA_AUTH_MODE=passphrase MIA_DATA_DIR="$WORK/data" MIA_TEST_POSTGRES_URL="$MIA_TEST_POSTGRES_URL" \
    MIA_REQUIRE_POSTGRES_TESTS=1 "$@"
}
printf 'Tested revision: %s\n' "$HEAD_SHA"
FILES="$(run_isolated node --import tsx --input-type=module -e '
  import { PG16_REQUIRED_TEST_FILES } from "./server/src/qa/pg16Evidence.ts";
  for (const file of PG16_REQUIRED_TEST_FILES) console.log(file.replace(/^server\//, ""));
')"
mapfile -t PG16_TEST_FILES <<<"$FILES"
(
  cd server
  # The fixture imports share one migration advisory lock. The cases themselves still use concurrent connections.
  run_isolated node ../node_modules/vitest/vitest.mjs run --no-file-parallelism "${PG16_TEST_FILES[@]}" \
    --reporter=default --reporter=json --outputFile.json="$WORK/logs/pg16.json" \
    --reporter=junit --outputFile.junit="$WORK/logs/pg16.xml" 2>&1 | tee "$WORK/logs/pg16.log"
)
[[ "$HEAD_SHA" == "$(git rev-parse HEAD)" && -z "$(git status --porcelain --untracked-files=all)" ]] || {
  echo "Tested checkout changed during PostgreSQL verification" >&2; exit 1;
}
run_isolated node --import tsx server/src/qa/verify-pg16-evidence.ts record "$WORK/logs" "$HEAD_SHA" | tee "$WORK/logs/verification.log"
