#!/usr/bin/env bash
# Fast local checks matching the fast CI gates (lint, format, brand assets, backend ESLint,
# and the CI tooling tests). Full builds and package test suites stay separate like in CI.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT/frontend"

npm run lint:ci
npm run format:check
npm run brand:check
npm run lint:backend
node --test \
  ../scripts/ci/lint-backend.test.mjs \
  ../scripts/ci/artifact-checksums.test.mjs \
  ../scripts/ci/slither-config.test.mjs \
  ../scripts/ci/quick-checks.test.mjs

cd "$ROOT"
node --test \
  scripts/ci/release-gate.test.mjs \
  scripts/ci/public-claim-scan.test.mjs \
  scripts/ci/deploy-scripts.test.mjs \
  scripts/ci/claim-evidence.test.mjs
