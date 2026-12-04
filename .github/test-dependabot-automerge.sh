#!/usr/bin/env bash
set -euo pipefail

workflow="$(dirname "$0")/workflows/dependabot-automerge.yml"
script=$(awk '/^        run: \|$/ { run = 1; next } run && !/^          / { exit } run { print substr($0, 11) }' "$workflow")
test -n "$script"

export REPO=example/augur BRANCH=dependabot/npm/example SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
other_pr='{"number":1,"author":{"login":"other"},"headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'
bot_pr='{"number":2,"author":{"login":"app/dependabot"},"headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'
stale_pr='{"number":2,"author":{"login":"app/dependabot"},"headRefOid":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}'
passing='{"check_runs":[{"name":"CI","status":"completed","conclusion":"success"}]}'

gh() {
  case "$1 $2" in
    'pr list')
      jq -r "${!#}" <<<"$MOCK_PULLS"
      ;;
    "api repos/$REPO/commits/$SHA/check-runs?per_page=100")
      jq -r "${!#}" <<<"$MOCK_CHECKS"
      ;;
    'pr merge')
      printf 'merge %s\n' "${*:3}"
      [[ " $* " == *' --rebase '* ]]
      ;;
    *)
      printf 'Unexpected gh command: %s\n' "$*" >&2
      return 1
      ;;
  esac
}
export -f gh

assert_merges() {
  local name=$1 pulls=$2 checks=$3 expected=$4 output actual
  output=$(MOCK_PULLS="$pulls" MOCK_CHECKS="$checks" bash -c "$script")
  actual=$(awk '/^merge /' <<<"$output")
  if [[ "$actual" != "$expected" ]]; then
    printf 'FAIL: %s\nExpected merge calls:\n%s\nActual merge calls:\n%s\n' "$name" "$expected" "$actual" >&2
    exit 1
  fi
  printf 'PASS: %s\n' "$name"
}

assert_merges 'A stale head skips the merge' "[$stale_pr]" "$passing" ''
assert_merges 'Each fallback requires the checked head' "[$other_pr,$bot_pr]" "$passing" \
  "merge 2 --repo $REPO --match-head-commit $SHA --squash
merge 2 --repo $REPO --match-head-commit $SHA --merge
merge 2 --repo $REPO --match-head-commit $SHA --rebase"
assert_merges 'A different author skips the merge' "[$other_pr]" "$passing" ''
assert_merges 'An empty check list skips the merge' "[$bot_pr]" '{"check_runs":[]}' ''
assert_merges 'A pending check skips the merge' "[$bot_pr]" '{"check_runs":[{"name":"CI","status":"in_progress"}]}' ''
assert_merges 'A failed check skips the merge' "[$bot_pr]" '{"check_runs":[{"name":"CI","status":"completed","conclusion":"failure"}]}' ''
