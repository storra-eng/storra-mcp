#!/usr/bin/env bash
# pre-push hook (.pre-commit-config.yaml): types and the test suite, the same checks as CI's server steps.
set -euo pipefail
# A git hook exports GIT_DIR and friends; anything a test runs with git must not act on this repo.
# shellcheck disable=SC2046
unset $(git rev-parse --local-env-vars)
cd "$(dirname "$0")/.."
[ -d node_modules ] || { echo "node_modules is missing: run npm ci, then push again." >&2; exit 1; }
npm run check
# Unused files, unused exports and import cycles (knip.json).
npx --yes knip@6.58.0 --include files,exports,cycles
npm test
