#!/usr/bin/env bash
# Run by git gtr in each new worktree (.gtrconfig): dependencies for the pre-push tests, and the git hooks (shared by
# every worktree of the clone).
set -euo pipefail
cd "$(dirname "$0")/.."
command -v pre-commit >/dev/null || { echo "pre-commit is not installed: brew install pre-commit" >&2; exit 1; }
pre-commit install
npm ci
