#!/usr/bin/env bash
set -euo pipefail
test "${GITHUB_REPOSITORY:-}" = "saevond-spec/AmaanaYt"
test "${GITHUB_REF:-}" = "refs/heads/main"
[[ "${GITHUB_SHA:-}" =~ ^[a-f0-9]{40}$ ]]
[[ "${EXPECTED:-}" =~ ^[a-f0-9]{64}$ ]]
test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
test "$(gh api repos/saevond-spec/AmaanaYt/git/ref/heads/main --jq .object.sha)" = "$GITHUB_SHA"
BRANCH="forge/syntax-coverage-${GITHUB_SHA:0:12}"
gh auth setup-git
existing="$(git ls-remote --heads origin "refs/heads/$BRANCH")"
if [[ -n "$existing" ]]; then
  git fetch --no-tags origin "refs/heads/$BRANCH"
  head="$(git rev-parse FETCH_HEAD)"
else
  node scripts/forge-repair.js --apply
  test "$(git diff --name-only)" = package.json
  test "$(sha256sum package.json | cut -d ' ' -f 1)" = "$EXPECTED"
  git config user.name "Amaana Forge"
  git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
  git switch -c "$BRANCH"
  git add -- package.json
  git commit -m "Forge: repair missing JavaScript validation coverage"
  head="$(git rev-parse HEAD)"
  node scripts/forge-verify-commit.js "$GITHUB_SHA" "$head" "$EXPECTED"
  test "$(gh api repos/saevond-spec/AmaanaYt/git/ref/heads/main --jq .object.sha)" = "$GITHUB_SHA"
  git push origin "HEAD:refs/heads/$BRANCH"
fi
node scripts/forge-verify-commit.js "$GITHUB_SHA" "$head" "$EXPECTED"
test "$(gh api repos/saevond-spec/AmaanaYt/git/ref/heads/main --jq .object.sha)" = "$GITHUB_SHA"
existing_pr="$(gh pr list --repo saevond-spec/AmaanaYt --head "$BRANCH" --base main --state all --json number --jq '.[0].number // empty')"
if [[ -n "$existing_pr" ]]; then
  echo "Existing repair PR #$existing_pr; no duplicate."
  exit 0
fi
gh pr create --repo saevond-spec/AmaanaYt --head "$BRANCH" --base main --title "Forge: repair missing JavaScript validation coverage" --body "Deterministic patch validated by the security audit and full regression suite. Parent, exact manifest change and digest independently verified. No automatic merge."
