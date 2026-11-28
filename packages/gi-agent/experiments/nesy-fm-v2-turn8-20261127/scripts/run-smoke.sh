#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
cd "$PACKAGE_DIR"
export GI_TCG_AUTHOR_ASSETS="${GI_TCG_AUTHOR_ASSETS:-repository}"
if [[ ! -f package.json ]]; then
  echo "gi-agent package directory not found: $PACKAGE_DIR" >&2
  exit 1
fi

CONFIG="experiments/nesy-fm-v2-turn8-20261127/smoke/tournament.json"
BATCH="experiments/nesy-fm-v2-turn8-20261127/smoke/r0-evidence.batch.json"
OUT="output/nesy-fm-v2-turn8-smoke-qwen-r1-20261126"
MODEL="qwen3.8-flash"
R0_PORTFOLIO="$OUT/portfolios/$MODEL/v4.0/0/portfolio.r0.json"
R1_PORTFOLIO="$OUT/portfolios/$MODEL/v4.0/0/portfolio.r1.json"
R0_RUN="$OUT/battles/$MODEL@r0__vs__$MODEL@r0/v4.0/0-vs-0"
R1_RUN="$OUT/battles/$MODEL@r1__vs__$MODEL@r0/v4.0/0-vs-0"
LOG_DIR="$OUT/logs"
ANALYSIS_DIR="$OUT/analysis"
mkdir -p "$LOG_DIR" "$ANALYSIS_DIR"

started="$(date +%s)"
r0_started="$started"
echo "[smoke] r0 pipeline started at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
pnpm exec gnx scripts/ops/model-tournament.ts "$CONFIG" pipeline --round 0 2>&1 | tee "$LOG_DIR/pipeline.r0.log"
test -f "$R0_PORTFOLIO"
r0_pipeline_finished="$(date +%s)"

# A 1-model/1-deck tournament has no official r0 pair. Run the pre-registered
# four-game V0 evidence batch before r1 so reflect receives own-generation evidence.
pnpm exec gnx src/runtime/plan-oneshot/cli/run-plan-batch.ts "$BATCH" 2>&1 | tee "$LOG_DIR/r0-evidence.batch.log"
r0_evidence_finished="$(date +%s)"

r1_started="$(date +%s)"
echo "[smoke] r1 pipeline started at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
pnpm exec gnx scripts/ops/model-tournament.ts "$CONFIG" pipeline --round 1 2>&1 | tee "$LOG_DIR/pipeline.r1.log"
test -f "$R1_PORTFOLIO"
r1_finished="$(date +%s)"

pnpm exec gnx src/runtime/plan-oneshot/cli/run-plan-mesh-stats.ts "$R0_RUN" --out "$ANALYSIS_DIR/r0.mesh.json" 2>&1 | tee "$LOG_DIR/mesh.r0.log"
pnpm exec gnx src/runtime/plan-oneshot/cli/run-plan-mesh-stats.ts "$R1_RUN" --out "$ANALYSIS_DIR/r1.mesh.json" 2>&1 | tee "$LOG_DIR/mesh.r1.log"
pnpm exec gnx experiments/nesy-fm-v2-turn8-20261127/scripts/audit-smoke.ts "$OUT" 2>&1 | tee "$LOG_DIR/audit.log"

finished="$(date +%s)"
cat > "$OUT/wall-clock.json" <<EOF
{
  "schema": "nesy-fm-smoke-wall-clock/1",
  "r0PipelineSeconds": $((r0_pipeline_finished-r0_started)),
  "r0EvidenceSeconds": $((r0_evidence_finished-r0_pipeline_finished)),
  "r1PipelineSeconds": $((r1_finished-r1_started)),
  "statisticsSeconds": $((finished-r1_finished)),
  "totalSeconds": $((finished-started))
}
EOF
cat "$OUT/wall-clock.json"
echo "[smoke] PASS: $OUT/SMOKE-GATE-OK.json"
