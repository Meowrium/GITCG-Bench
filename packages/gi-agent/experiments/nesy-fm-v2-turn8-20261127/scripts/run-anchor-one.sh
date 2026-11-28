#!/usr/bin/env bash
set -euo pipefail
if [[ "$#" -ne 1 ]]; then
  echo "usage: run-anchor-one.sh <batch-config.json>" >&2
  exit 1
fi
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
cd "$PACKAGE_DIR"
CONFIG="$1"
if [[ "$CONFIG" != /* ]]; then
  CONFIG="$PACKAGE_DIR/$CONFIG"
fi
pnpm exec gnx src/runtime/plan-oneshot/cli/run-plan-batch.ts "$CONFIG"
