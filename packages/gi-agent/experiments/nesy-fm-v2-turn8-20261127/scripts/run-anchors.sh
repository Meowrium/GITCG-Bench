#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
cd "$PACKAGE_DIR"
ANCHOR_CONCURRENCY="${ANCHOR_CONCURRENCY:-14}"
CONFIG_DIR="experiments/nesy-fm-v2-turn8-20261127/main/anchors/configs"
shopt -s nullglob
configs=("$CONFIG_DIR"/*.json)
if [[ "${#configs[@]}" -ne 120 ]]; then
  echo "Expected 120 anchor configs, found ${#configs[@]}" >&2
  exit 1
fi
printf '%s\0' "${configs[@]}" | xargs -0 -n1 -P "$ANCHOR_CONCURRENCY" bash experiments/nesy-fm-v2-turn8-20261127/scripts/run-anchor-one.sh
