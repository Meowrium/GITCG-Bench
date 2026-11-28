#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
cd "$PACKAGE_DIR"
export GI_TCG_AUTHOR_ASSETS="${GI_TCG_AUTHOR_ASSETS:-repository}"

OUT="output/nesy-fm-v2-turn8-main-r2-20261126"
PLAN_DIR="$OUT/plans/mimo-v2.6-flash/v4.0"
PLAN="$PLAN_DIR/general.2.r0.json"
RECOVERY_OUT="output/nesy-fm-v2-turn8-recovery-mimo-general2-20261127"
PREVIOUS="$RECOVERY_OUT/previous-turn4-attempts"
mkdir -p "$PREVIOUS"

if [[ -f "$PLAN" ]]; then
  echo "Refusing recovery overwrite: plan already exists: $PLAN" >&2
  exit 1
fi
if pgrep -f '[m]odel-tournament.ts experiments/nesy-fm-v2-turn8-20261127/main/tournament.json' >/dev/null; then
  echo "Refusing recovery while the main tournament is active" >&2
  exit 1
fi

cp -p "$OUT/state.json" "$PREVIOUS/state.json"
for file in "$PLAN".*; do
  [[ -e "$file" ]] || continue
  cp -p "$file" "$PREVIOUS/"
done

base_seed=20354699
for attempt in 1 2 3; do
  seed=$((base_seed + attempt * 1009))
  if [[ "$attempt" -eq 1 ]]; then seed="$base_seed"; fi
  echo "[recovery] MiMo General deck 2: attempt $attempt/3, turns=8"
  if pnpm exec gnx src/runtime/plan-oneshot/cli/run-plan-author.ts -- \
    --deck ATAw4xwOAUBg5E8OBNDw7ZAPCRAA8ZcPCUBw9LwPC1DA9cgPDGCA9skQDLGQC9sRDjAA \
    --opponent-set "$PLAN_DIR/opponent-set.txt" \
    --game-version v4.0.0 \
    --out "$PLAN" \
    --seed "$seed" \
    --temperature 0.2 \
    --model mimo-v2.6-flash \
    --thinking-effort max \
    --turns 8 \
    --repair 0 \
    --strategy-form v2 \
    --option-sequences on \
    --stream \
    --max-tokens 65536; then
    node -e 'const fs=require("fs"); const [plan,harness]=process.argv.slice(1); const p=JSON.parse(fs.readFileSync(plan,"utf8")); const h=JSON.parse(fs.readFileSync(harness,"utf8")); if(p.version!=="GamePlanV2"||h.turns!==8||h.planWritten!==true) throw new Error("recovery artifact gate failed")' "$PLAN" "$PLAN.harness.json"
    node -e 'const fs=require("fs"); const [path,attempt]=process.argv.slice(1); fs.writeFileSync(path,JSON.stringify({schema:"recovery-general-turns-result/1",status:"passed",key:"author|mimo-v2.6-flash|v4.0|general|2",turns:8,attemptUsed:Number(attempt),completedAt:new Date().toISOString()},null,2)+"\n")' "$RECOVERY_OUT/result.json" "$attempt"
    echo "[recovery] PASS; rerun the official pipeline to adopt and validate the artifact"
    exit 0
  fi
done

node -e 'const fs=require("fs"); const path=process.argv[1]; fs.writeFileSync(path,JSON.stringify({schema:"recovery-general-turns-result/1",status:"failed",key:"author|mimo-v2.6-flash|v4.0|general|2",turns:8,attempts:3,completedAt:new Date().toISOString()},null,2)+"\n")' "$RECOVERY_OUT/result.json"
echo "[recovery] FAILED after 3 attempts" >&2
exit 1
