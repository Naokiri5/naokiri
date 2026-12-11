#!/usr/bin/env bash
set -euo pipefail
# Local offline engineering verification, NOT a release certificate.
# Requires npm ci (including devDependencies) beforehand. Never targets a deployed server.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
case "${1:---full}" in
  --full|--p0-only) mode="${1:---full}" ;;
  *) echo "Usage: bash scripts/verify-brainos-phases.sh [--full|--p0-only]" >&2; exit 2 ;;
esac
if [[ $# -gt 1 ]]; then exit 2; fi
HEAD_SHA="$(git rev-parse HEAD)"
if [[ -n "${EXPECTED_SHA:-}" && "$HEAD_SHA" != "$EXPECTED_SHA" ]]; then
  echo "Unexpected tested commit" >&2; exit 1
fi
if [[ -n "$(git status --porcelain --untracked-files=all)" ]]; then
  echo "Worktree changes (including untracked files): commit or stash before verification" >&2; exit 1
fi
node -e 'const [major,minor]=process.versions.node.split(".").map(Number); if(major<22||(major===22&&minor<13))process.exit(1)'
if [[ ! -f node_modules/vitest/vitest.mjs ]]; then echo "Install dependencies with npm ci first" >&2; exit 1; fi
umask 077
WORK="$(mktemp -d "${RUNNER_TEMP:-/tmp}/mia-brainos-verify.XXXXXXXX")"
mkdir -p "$WORK/data" "$WORK/home" "$WORK/tmp" "$WORK/logs"
cleanup() {
  local status=$?
  trap - EXIT
  rm -rf -- "$WORK/data" "$WORK/home" "$WORK/tmp"
  printf "Offline verification reports and logs (exit %s): %s/logs\n" "$status" "$WORK" >&2
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# Start from an empty environment: no inherited wallet/provider credentials,
# live-test flag, production DB path, NODE_OPTIONS or deployment URL.
run_offline() {
  env -i PATH="$PATH" HOME="$WORK/home" TMPDIR="$WORK/tmp" CI=true TZ=UTC \
    MIA_OFFLINE=1 MIA_AUTH_MODE=passphrase MIA_HOST=127.0.0.1 \
    MIA_DATA_DIR="$WORK/data" MIA_LOG=warn "$@"
}
step() {
  local name="$1"; shift
  printf "\n[%s] %s\n" "$HEAD_SHA" "$name"
  run_offline "$@" 2>&1 | tee "$WORK/logs/$name.log"
}
if [[ "$mode" == --full ]]; then
  step secret-scan node scripts/secret-scan.mjs
  step authority-preflight npm run qa:authority -w server
  step typecheck npm run typecheck
  step build npm run build
  # Full canonical suite includes AST boundaries, PAPER lifecycle, OMS, QCI,
  # backtest, DITAS and release-lock tests. Do not filter away missing assertions.
  step server-tests npm test -w server
  step web-tests npm test -w web
fi
# Use the exact same canonical list that the evidence verifier enforces.
p0_files="$(run_offline node --import tsx server/src/qa/verify-p0-evidence.ts files)"
[[ -n "$p0_files" ]] || { echo "Missing P0 file list" >&2; exit 1; }
mapfile -t test_files <<< "$p0_files"
step promotion-shell-syntax bash -n scripts/promote-live-bounded.sh
step feature-ingest-latency node --import tsx scripts/benchmark-feature-ingest.mjs
(
  cd server
  # Keep the real QCI commit deadline in the evidence gate. Run shuffled files
  # serially so unrelated fixtures cannot contend for the same CI CPU budget.
  for seed in 13701 13702 13703; do
    step "p0-$seed" node ../node_modules/vitest/vitest.mjs run --no-file-parallelism \
      --sequence.shuffle --sequence.seed="$seed" \
      --reporter=default --reporter=json --outputFile.json="$WORK/logs/p0-$seed.json" \
      --reporter=junit --outputFile.junit="$WORK/logs/p0-$seed.xml" \
      "${test_files[@]}"
  done
)
if [[ "$HEAD_SHA" != "$(git rev-parse HEAD)" || -n "$(git status --porcelain --untracked-files=all)" ]]; then
  echo "Tested checkout changed during P0 verification" >&2; exit 1
fi
step p0-evidence node --import tsx server/src/qa/verify-p0-evidence.ts record "$WORK/logs" "$HEAD_SHA"
printf "\nOffline verification passed for %s (%s).\n" "$HEAD_SHA" "$mode"
echo "Not certified: historical profitability, external venue settlement, real Vercel/Privy/Cloudflare, prospective soak or LIVE."
echo "Browser E2E and dependency audit remain separate existing CI checks."
