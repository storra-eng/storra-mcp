---
description: Safely maintain repository automation and GitHub settings
paths:
  - ".github/**"
  - "scripts/configure-github-repository.sh"
  - "README.md"
---

# GitHub automation

This repository is public and uses squash-only pull-request merges and automatic
deletion of merged source branches. `scripts/configure-github-repository.sh`
applies those merge settings and never changes visibility.

Keep workflows and repository automation specific to the project that needs
them. Do not copy deployment, CI, or integration configuration from another
repository without validating its dependencies and credentials.
