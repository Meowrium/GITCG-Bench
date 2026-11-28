#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
cd "$PACKAGE_DIR"
export GI_TCG_AUTHOR_ASSETS="${GI_TCG_AUTHOR_ASSETS:-repository}"
if [[ "${SMOKE_GATE_OK:-}" != "1" ]] || [[ ! -f output/nesy-fm-v2-turn8-smoke-qwen-r1-20261126/SMOKE-GATE-OK.json ]]; then
  echo "Refusing ablation: run scripts/run-smoke.sh successfully and set SMOKE_GATE_OK=1" >&2
  exit 1
fi

RUN_MEASURE="${RUN_MEASURE:-1}"
MEASURE_CONCURRENCY="${MEASURE_CONCURRENCY:-14}"
ARMS=(v1 v2-mesh v2-mesh-script)
for arm in "${ARMS[@]}"; do
  CONFIG="experiments/nesy-fm-v2-turn8-20261127/ablation/$arm.tournament.json"
  case "$arm" in
    v1) OUT="output/nesy-fm-v2-turn8-ablation-v1-r1-20261126" ;;
    v2-mesh) OUT="output/nesy-fm-v2-turn8-ablation-v2-mesh-r1-20261126" ;;
    v2-mesh-script) OUT="output/nesy-fm-v2-turn8-ablation-v2-mesh-script-r1-20261126" ;;
  esac
  LOG_DIR="$OUT/logs"
  mkdir -p "$LOG_DIR"
  CLOCK="$OUT/run-wall-clock.tsv"
  printf 'stage\tstarted_utc\tseconds\n' > "$CLOCK"
  for round in 0 1; do
    started="$(date +%s)"
    started_utc="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    pnpm exec gnx scripts/ops/model-tournament.ts "$CONFIG" pipeline --round "$round" 2>&1 | tee "$LOG_DIR/pipeline.r$round.log"
    finished="$(date +%s)"
    printf 'pipeline.r%s\t%s\t%s\n' "$round" "$started_utc" "$((finished-started))" >> "$CLOCK"
  done
  pnpm exec gnx scripts/ops/model-tournament.ts "$CONFIG" export 2>&1 | tee "$LOG_DIR/export.log"
  pnpm exec gnx scripts/ops/model-tournament.ts "$CONFIG" analyze 2>&1 | tee "$LOG_DIR/analyze.log"
  if [[ "$RUN_MEASURE" == "1" ]]; then
    pnpm exec gnx scripts/ops/tournament-measure.ts "$OUT" gen 2>&1 | tee "$LOG_DIR/measure.gen.log"
    pnpm exec gnx scripts/ops/tournament-measure.ts "$OUT" run --concurrency "$MEASURE_CONCURRENCY" 2>&1 | tee "$LOG_DIR/measure.run.log"
    pnpm exec gnx scripts/ops/tournament-measure.ts "$OUT" export 2>&1 | tee "$LOG_DIR/measure.export.log"
    pnpm exec gnx scripts/ops/tournament-measure.ts "$OUT" report 2>&1 | tee "$LOG_DIR/measure.report.log"
  fi
  cat "$CLOCK"
done
