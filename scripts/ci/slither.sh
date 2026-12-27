#!/usr/bin/env bash
# Run the locked Slither version against base-contracts using the repository config.
# Existing findings are reported, never filtered here; this is intentionally not a CI gate
# until the existing report is clean.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
REQUIREMENTS="$ROOT/base-contracts/requirements-slither.txt"
CONFIG="$ROOT/slither.config.json"
EXPECTED="$(sed -n 's/^slither-analyzer==\([^[:space:]]*\)$/\1/p' "$REQUIREMENTS")"

if [[ -z "$EXPECTED" ]]; then
  echo "slither.sh: missing pinned slither-analyzer version in $REQUIREMENTS" >&2
  exit 2
fi

if ! command -v slither >/dev/null 2>&1; then
  echo "slither.sh: slither is not installed; install with:" >&2
  echo "  python3 -m pip install -r base-contracts/requirements-slither.txt" >&2
  exit 127
fi

INSTALLED="$(slither --version | head -n 1 | tr -d '[:space:]')"
if [[ "$INSTALLED" != "$EXPECTED" ]]; then
  echo "slither.sh: expected slither $EXPECTED, found '$INSTALLED'" >&2
  exit 2
fi

cd "$ROOT/base-contracts"
exec slither . --config "$CONFIG" --fail-high
